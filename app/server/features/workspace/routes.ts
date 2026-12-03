import { Router } from 'express';
import type { AppConfig } from '../../core/config';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import type { AuthedRequest } from '../auth/middleware';
import { WorkspaceService, wsId, wsType, type WorkspaceActor } from './service';
import { WorkspaceReader, listFoldersQuery, listRefsQuery, searchFoldersQuery } from './reader';
import { WorkspaceCurator } from './writer';
import { hasGlobalPermission } from './acl';
import { recycleView, runRecycle } from './recycle';
import { WorkspaceBatch } from './batch';
import { actorOf as actorNameOf } from '../../core/actor';
import { addMaterialRefInFolder, createMaterialInFolder, listMaterialCandidates } from './material-create';

 

function actorOf(req: AuthedRequest): WorkspaceActor {
  const user = req.user;
  // requireAuth 已在路由链上，这里再兜一次：宁可 401，也不要用一个空身份往下走
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
  return { userId: user.id };
}

/** 路径参数解析：只报参数名，**不回显传入值**（避免把非法输入原样打回给调用方） */
function idParam(value: string | undefined, name: string): number {
  const parsed = wsId.safeParse(Number(value));
  if (!parsed.success) throw AppError.badRequest(`路径参数 ${name} 必须是正整数`);
  return parsed.data;
}

export function workspaceRoutes(db: Db, config: AppConfig) {
  const router = Router();
  /** 回收物理文件要读与下载同一批目录：uploadDir 为主，旧共享目录只做回退 */
  const storage = { uploadDir: config.uploadDir, legacyUploadDir: config.legacyUploadDir };
  /**
   * 回收记录的状态查询/重试：只给具备"删除文件本体"权限的账号。
   * 不用目录授权：能收拾某个目录 ≠ 能看/重试别人的文件回收。
   */
  const assertRecycleReader = (user: { id: number } | null | undefined) => {
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    if (!hasGlobalPermission(db, user.id, 'document.delete')) {
      throw AppError.forbidden('需要权限：删除文档（document.delete）');
    }
  };
  const serviceFor = (req: AuthedRequest) => new WorkspaceService(db, actorOf(req));

  // --- 项目 ---
  router.get('/ws/projects', (req, res) => {
    res.json({ data: serviceFor(req as AuthedRequest).projects() });
  });

  router.post('/ws/projects', (req, res) => {
    res.status(201).json({ data: serviceFor(req as AuthedRequest).createProject(req.body) });
  });

   
  // 这是唯一能在 HTTP 上产生第一份 folder.grant 的入口，仅系统管理员可调用，
  // 且只处理空项目；不接受任何既有 folder_id。
  router.post('/ws/projects/:projectId/initialize', (req, res) => {
    const projectId = idParam(req.params.projectId, 'projectId');
    res.json({ data: serviceFor(req as AuthedRequest).initializeProject(projectId, req.body) });
  });

  // --- 成员 ---
  router.get('/ws/projects/:projectId/members', (req, res) => {
    const projectId = idParam(req.params.projectId, 'projectId');
    res.json({ data: serviceFor(req as AuthedRequest).members(projectId) });
  });

  router.put('/ws/projects/:projectId/members', (req, res) => {
    const projectId = idParam(req.params.projectId, 'projectId');
    res.json({ data: serviceFor(req as AuthedRequest).putMember(projectId, req.body) });
  });

  router.delete('/ws/projects/:projectId/members/:userId', (req, res) => {
    const projectId = idParam(req.params.projectId, 'projectId');
    const userId = idParam(req.params.userId, 'userId');
    res.json({ data: serviceFor(req as AuthedRequest).removeMember(projectId, userId, req.body ?? {}) });
  });

   
   
  router.get('/ws/folders', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const query = listFoldersQuery.parse(req.query);
    res.json({ data: new WorkspaceReader(db, user.id).listFolders(query) });
  });

  // 目录搜索必须放在 /ws/folders/:folderId/... 之前，避免被参数路由吃掉
  router.get('/ws/folders/search', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const query = searchFoldersQuery.parse(req.query);
    res.json({ data: new WorkspaceReader(db, user.id).searchFolders(query) });
  });

  router.get('/ws/folders/:folderId/refs', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const folderId = idParam(req.params.folderId, 'folderId');
    const query = listRefsQuery.parse(req.query);
    res.json({ data: new WorkspaceReader(db, user.id).listRefs(folderId, query) });
  });

   
  router.post('/ws/folders/:folderId/refs', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const folderId = idParam(req.params.folderId, 'folderId');
    res.status(201).json({ data: new WorkspaceCurator(db, user.id, 'POST /api/ws/folders/:folderId/refs').addRef(folderId, req.body) });
  });

  // 移除前先看：还有几处引用、是不是最后一份、能不能动本体（只读，不写库）
  router.get('/ws/folders/:folderId/refs/:refId/removal-preview', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const folderId = idParam(req.params.folderId, 'folderId');
    const refId = idParam(req.params.refId, 'refId');
    res.json({ data: new WorkspaceCurator(db, user.id, 'GET /api/ws/folders/:folderId/refs/:refId/removal-preview').removalPreview(folderId, refId) });
  });

  router.delete('/ws/folders/:folderId/refs/:refId', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const folderId = idParam(req.params.folderId, 'folderId');
    const refId = idParam(req.params.refId, 'refId');
    const entryPoint = 'DELETE /api/ws/folders/:folderId/refs/:refId';
    const result = new WorkspaceCurator(db, user.id, entryPoint).removeRef(folderId, refId, req.body ?? {});
    /**
     * 事务已提交，再来碰磁盘。失败不回滚数据库——回滚只会让"记录还在、文件已被删"
     * 变成更难解释的状态；宁可留一条 `failed` 记录让人重试。
     */
    if (result.recycle) {
      const recycle = runRecycle(db, storage, Number(result.recycle.id), actorNameOf(req) ?? `user:${user.id}`, entryPoint);
      res.json({ data: { ...result, recycle } });
      return;
    }
    res.json({ data: result });
  });

  // 回收记录：查实际完成状态 / 失败后重试（幂等）
  router.get('/ws/recycles/:id', (req, res) => {
    const user = (req as AuthedRequest).user;
    assertRecycleReader(user);
    res.json({ data: recycleView(db, idParam(req.params.id, 'id')) });
  });

  router.post('/ws/recycles/:id/retry', (req, res) => {
    const user = (req as AuthedRequest).user;
    assertRecycleReader(user);
    const id = idParam(req.params.id, 'id');
    const entryPoint = 'POST /api/ws/recycles/:id/retry';
    res.json({ data: runRecycle(db, storage, id, actorNameOf(req) ?? `user:${user!.id}`, entryPoint) });
  });

  // 单条引用移动（P3-B）：保留 ref_id，只换目录
  router.post('/ws/folders/:folderId/refs/:refId/move', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const folderId = idParam(req.params.folderId, 'folderId');
    const refId = idParam(req.params.refId, 'refId');
    const body = (req.body ?? {}) as { target_folder_id?: unknown; acl_version?: unknown };
    const target = wsId.parse(body.target_folder_id);
    // 只把纪元透传给服务层：body 里其余字段不回灌，避免把请求体形状带进领域层
    res.json({ data: new WorkspaceCurator(db, user.id, 'POST /api/ws/folders/:folderId/refs/:refId/move').moveRef(folderId, refId, target, { acl_version: body.acl_version }) });
  });

  // 既有“普通夹已移空、管理锚点仍滞留”的窄修复入口。不扫描或批量迁移全库。
  router.post('/ws/folders/:folderId/managed-anchor-repair', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const folderId = idParam(req.params.folderId, 'folderId');
    const body = (req.body ?? {}) as { document_id?: unknown; acl_version?: unknown };
    res.json({
      data: new WorkspaceCurator(
        db,
        user.id,
        'POST /api/ws/folders/:folderId/managed-anchor-repair',
      ).repairManagedAnchorStuckAtEmptyFolder(folderId, idParam(String(body.document_id ?? ''), 'document_id'), {
        acl_version: body.acl_version,
      }),
    });
  });

  // 原子批量复制/剪切（P3-C）：一次请求、整批校验、整批提交
  router.post('/ws/batch', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const result = new WorkspaceBatch(db, user.id).execute(req.body);
    res.status(result.replayed ? 200 : 201).json({ data: result });
  });

  // --- 目录 → 项目绑定 ---
  router.put('/ws/folders/:folderId/binding', (req, res) => {
    const folderId = idParam(req.params.folderId, 'folderId');
    res.json({ data: serviceFor(req as AuthedRequest).bindFolder(folderId, req.body) });
  });

  // --- 目录授权：查询 / 授予或覆盖 / 撤销 ---
  // 注意：GET 返回的是**当前授权**，不是拟议影响预览。拟议预览本批未实现（见 API-B1.md）。
  router.get('/ws/folders/:folderId/grants', (req, res) => {
    const folderId = idParam(req.params.folderId, 'folderId');
    res.json({ data: serviceFor(req as AuthedRequest).folderGrants(folderId) });
  });

  // --- 目录授权范围内的成员查询（只读、最少字段）---
  // 与"项目成员管理"分开：目录 folder.grant 即可查本项目有效成员，不需 manager，
  // 也不能借此增删成员。项目由服务端按目录有效绑定推导，客户端无法指定 projectId。
  router.get('/ws/folders/:folderId/grant-candidates', (req, res) => {
    const folderId = idParam(req.params.folderId, 'folderId');
    res.json({ data: serviceFor(req as AuthedRequest).grantCandidates(folderId, req.query) });
  });

  router.put('/ws/folders/:folderId/grants', (req, res) => {
    const folderId = idParam(req.params.folderId, 'folderId');
    res.json({ data: serviceFor(req as AuthedRequest).putFolderGrant(folderId, req.body) });
  });

  router.delete('/ws/folders/:folderId/grants/:userId', (req, res) => {
    const folderId = idParam(req.params.folderId, 'folderId');
    const userId = idParam(req.params.userId, 'userId');
    res.json({ data: serviceFor(req as AuthedRequest).revokeFolderGrant(folderId, userId, req.body ?? {}) });
  });

  // --- 对象授权：查询 / 授予或覆盖 / 撤销 ---
  router.get('/ws/objects/:type/:objectId/grants', (req, res) => {
    const type = wsType.parse(req.params.type);
    const objectId = idParam(req.params.objectId, 'objectId');
    res.json({ data: serviceFor(req as AuthedRequest).objectGrants(type, objectId) });
  });

  router.put('/ws/objects/:type/:objectId/grants', (req, res) => {
    const type = wsType.parse(req.params.type);
    const objectId = idParam(req.params.objectId, 'objectId');
    res.json({ data: serviceFor(req as AuthedRequest).putObjectGrant(type, objectId, req.body) });
  });

   
  //
  // 三条入口都只接受目录 ID 与业务字段：**项目从目录推导**，请求体里的 project_id 一律无效
  // （入参 schema 是 .strict()，多传即 400）。权限在服务事务内重新判定，路由层只登记业务权限。
  router.post('/ws/folders/:folderId/materials', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const folderId = idParam(req.params.folderId, 'folderId');
    const result = createMaterialInFolder(db, {
      userId: user.id,
      actorName: actorNameOf(req),
      entryPoint: 'POST /api/ws/folders/:folderId/materials',
      folderId,
      body: req.body,
    });
    res.status(result.replayed ? 200 : 201).json({ data: result });
  });

  router.get('/ws/folders/:folderId/material-candidates', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const folderId = idParam(req.params.folderId, 'folderId');
    res.json({ data: listMaterialCandidates(db, { userId: user.id, folderId, query: req.query }) });
  });

  router.post('/ws/folders/:folderId/material-refs', (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw AppError.unauthorized();
    const folderId = idParam(req.params.folderId, 'folderId');
    const result = addMaterialRefInFolder(db, {
      userId: user.id,
      entryPoint: 'POST /api/ws/folders/:folderId/material-refs',
      folderId,
      body: req.body,
    });
    res.status(result.already_exists ? 200 : 201).json({ data: result });
  });

  router.delete('/ws/objects/:type/:objectId/grants/:userId', (req, res) => {
    const type = wsType.parse(req.params.type);
    const objectId = idParam(req.params.objectId, 'objectId');
    const userId = idParam(req.params.userId, 'userId');
    res.json({ data: serviceFor(req as AuthedRequest).revokeObjectGrant(type, objectId, userId, req.body ?? {}) });
  });

  return router;
}
