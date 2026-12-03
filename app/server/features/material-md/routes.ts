import { trackTransfer } from '../download-audit';
import type { Request, Response } from 'express';
import multer from 'multer';
import { createHash } from 'node:crypto';
import { Router } from 'express';
import type { Db } from '../../core/database';
import type { AppConfig } from '../../core/config';
import { asyncHandler, idParam } from '../../core/http';
import { AppError } from '../../core/errors';
import { actorOf, actorRefOf } from '../../core/actor';
import { subjectOf } from './access-guard';
import {
  assertBomTreeReadable,
  assertEntityReadable,
  bomDirectMaterialIds,
  unreadableAmong,
  rejectUnreadable,
} from '../workspace/material-visibility';
import { assertReqOperable, assertReqVisible, canReadReq, loadReqScope } from './req-access';
import { describeReqReceiptStatus } from './req-status';
import * as service from './service';
import * as reqService from './req';
import { exportReqOrgExcel, exportReqToExcel } from './erp-excel';
import { describeBaseExport } from './erp-export';
import { describeReqOrgExport } from './erp-org-export';
import * as bomService from './bom';
import { exportBomToExcel } from './bom-excel';
import { searchMaterials } from './search';
import * as clipboardService from './clipboard';
import * as viewConfigService from './view-config';
import * as bulkService from './bulk';
import * as saveAsService from './save-as';
import * as treeOpsService from './tree-ops';
import * as auditService from './audit';
import * as bomChangeService from './bom-change';
import * as suiteService from './suite';
import * as usageService from './usage';
import * as mbomService from './mbom';
import * as materialChangeService from './material-change';
import * as packageBomService from './package-bom';
import * as reconcileService from './reconcile';
import * as mergeService from './merge';
import * as qualityService from './quality';
import { listDicts, getDictItems } from './dict';
import { resolveNewUom, resolveUomOnUpdate } from './uom';
import { readAssetForCreate, readAssetForUpdate, resolveNewMaterial } from './erp-attribute';
import { createNode, deleteNode, getChildren, importCategoryTree, listCategoryTree, moveNode, updateNode } from './category';
import { ackMany, defaultOutboxRoot, listOutbox, outboxStats } from './outbox';
import { quarantineProtectedOutbox } from './outbox-guard';
import { denyOutbound, outboundStatus } from './outbound-policy';
import { createMaterialsInManagedFolder, fingerprintOf, ownershipPolicy, parseFolderId, requireActor, requireRequestId } from '../ownership/create';
import {
  commitReceiptBatch, materializeLine, readExportSnapshot, receiveAndMaterializeLine, type BatchRow,
  type Subject as ReceiptSubject,
} from './receipt';
import { MAX_RECEIPT_BYTES, matchReceiptRows, parseReceiptWorkbook } from './receipt-excel';
import { assertPreviewBinding, createPreview, getPreview, snapshotKeyOf } from './receipt-preview';
import { assertReceiptOperator } from './req-access';
import { getOrCreateBaseSnapshot } from './export-snapshot';
import { issueReceipt } from './receipt';
import { bomOwnershipPolicy, createBomInManagedFolder, findObjectAnchor } from '../ownership/bom-create';
import { listManagedFolderCandidates } from '../ownership/managed-folder';

/**
 * 物料主数据模块路由（新规则：编码 1 位财务大类 + 10 位流水、查重名称+规格）
 */

 
function auditMaterial(db: Db, req: Request, action: string, before: any, after: any, reason?: string): void {
  auditService.audit(db, {
    entity_type: 'material',
    entity_id: after.id,
    action,
    before_value: before
      ? { status: before.status, mat_code: before.mat_code, mat_name: before.mat_name, mat_spec: before.mat_spec }
      : null,
    after_value: { status: after.status, mat_code: after.mat_code, mat_name: after.mat_name, mat_spec: after.mat_spec },
    operator: actorOf(req),
    entry_point: `${req.method} ${req.path}`,
    // 原因：停用/报废/升版在界面上是必填的。原先后端丢掉了，留痕里只能显示空。
    reason,
  });
}

// 物料 CRUD
export function materialRoutes(db: Db) {
  const router = Router();

  // 列表
  router.get('/md/materials', (req, res) => {
    const result = service.listMaterials(db, {
      subject: subjectOf(req) ?? undefined,
      page: req.query.page ? Number(req.query.page) : undefined,
      size: req.query.size ? Number(req.query.size) : undefined,
      keyword: req.query.keyword as string | undefined,
      mat_type: req.query.mat_type as string | undefined,
      status: req.query.status as string | undefined,
      mat_group_id: req.query.mat_group_id ? Number(req.query.mat_group_id) : undefined,
      ctrl_level: req.query.ctrl_level as string | undefined,
    });
    res.json({ data: result });
  });

  // 详情
  router.get('/md/materials/:id', (req, res) => {
    const material = service.findMaterial(db, idParam(req.params.id));
    res.json({ data: material });
  });

  // 创建（草稿）
  //
   
  // 在这里归并成编码；其余写法直接 400，由填表人明确选择 —— 不静默猜、不做物理换算。
  // 留空仍沿用系统既定默认（`createMaterial` 内 `?? 'pcs'`），不在这里另立一个默认值。
  router.post('/md/materials', (req, res) => {
    const body = { ...req.body };
    if (typeof body.base_uom === 'string' && body.base_uom.trim()) {
      body.base_uom = resolveNewUom(body.base_uom);
    } else if ('base_uom' in body) {
      delete body.base_uom;
    }
    // ERP-R2：新增物料必须带「是否固定资产」；界面默认否，接口缺省也落 0（不落 NULL——
    // NULL 是"历史未确认"，新对象没有这个借口）。
    //
    // 解析统一走 `readAssetForCreate`：不再用 `body.is_fixed_asset ? 1 : 0` —— 表单传的是
    // 字符串 `'0'`，那是**真值**，选"否"会被存成"是"，而且全程不报错。
    body.is_fixed_asset = readAssetForCreate(body as Record<string, unknown>);
    // 资产 + 非外购 = 冲突；单位也在同一处规范化（与绿色工具同一份规则）
    const resolved = resolveNewMaterial({
      base_uom: body.base_uom, sup_type: String(body.sup_type ?? ''),
      is_fixed_asset: body.is_fixed_asset, material_name: String(body.mat_name ?? ''),
    });
    body.base_uom = resolved.unit_code;

     
     
    const folderId = parseFolderId(body.folder_id);
    const policy = ownershipPolicy(req.app.locals.config as Partial<AppConfig> | undefined);
    const { folder_id: _folder, request_id: _request, ...fields } = body;

    if (folderId === null) {
      if (policy === 'require') {
        throw AppError.badRequest(
          '新建物料必须选择一个管理目录：请先选择资料库中已绑定项目、且你有「新增/读取/编辑」权限的目录。'
          + '（本轮由 MD_NEW_OBJECT_OWNERSHIP=require 启用；不选目录的旧接口行为只在兼容模式下保留）',
        );
      }
      const material = service.createMaterial(db, { ...body, created_by: actorOf(req) });
      auditMaterial(db, req, 'create', null, material);
      res.status(201).json({ data: material });
      return;
    }

    const { userId, actorName } = requireActor(req);
    const requestId = requireRequestId(body.request_id);
    const result = createMaterialsInManagedFolder(db, {
      userId, actorName, entryPoint: 'POST /md/materials', folderId, requestId,
      action: 'material.create.ledger',
      // 指纹含目录与全部业务字段：同 request_id 改了任何一项都算另一件事（409）
      fingerprint: fingerprintOf({ folder_id: folderId, ...fields }),
      build: () => ({ inputs: [{ ...(fields as service.CreateMaterialInput), created_by: actorName }] }),
    });
    res.status(201).json({
      data: result.materials[0],
      meta: {
        folder_id: result.folder_id, project_id: result.project_id,
        ref_id: result.ref_ids[0], request_id: result.request_id, replayed: result.replayed,
      },
    });
  });

  /**
   * 管理目录候选（台账新建/批量导入的目录选择器）。
   *
   * 只读；只列"当前账号真能建料"的目录（资料库 + 有效项目 + 三项能力）。
   * 返回 `policy` 让界面知道要不要标必填——但服务端每次都重新判，界面只是提示。
   */
  router.get('/md/ownership/folders', (req, res) => {
    const { userId } = requireActor(req);
    const query = typeof req.query.q === 'string' ? req.query.q : '';
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    res.json({
      data: {
        policy: ownershipPolicy(req.app.locals.config as Partial<AppConfig> | undefined),
        items: listManagedFolderCandidates(db, userId, {
          query, limit: Number.isFinite(limit) ? limit : undefined,
        }),
      },
    });
  });

  // 更新（仅草稿态）
  // 乐观锁：客户端把"打开编辑时拿到的 updatedAt"放这里原样带回。
  // 不传仍可保存（兼容老前端），但就失去"防覆盖"保护 —— 所以新前端一律带。
  router.patch('/md/materials/:id', (req, res) => {
    const expectUpdatedAt = req.body?.expected_updated_at ?? req.header('if-unmodified-since') ?? undefined;
    const { expected_updated_at: _ignored, ...patch } = req.body ?? {};
    const id = idParam(req.params.id);
    const before = service.findMaterial(db, id);
    // 单位：只有**真的换了**才校验并改写；与库里相同就整项丢掉。
    // 表单会把整行原样回传，不这么做的话"只改图号"也会顺手把历史的 `件` 改成 `pcs`。
    if (typeof patch.base_uom === 'string') {
      const normalized = resolveUomOnUpdate(patch.base_uom, before.base_uom);
      if (normalized === undefined) delete patch.base_uom;
      else patch.base_uom = normalized;
    }
    // 资产标记：**键在**才校验并改写；键不在就一个字节都不动。
    //
    // 这里必须显式区分三种状态，混在一起就出事：
    //   键不存在   → 用户没碰这一项（整行回传也一样）→ 保持原值，NULL 仍是 NULL；
    //   键存在且合法 → 用户明确选了 是/否 → 落 0/1；
    //   键存在但非法（含显式 null）→ 400，不猜、不兜底成 0。
    // 旧实现用 `patch.is_fixed_asset ? 1 : 0`：`'0'` 是真值 → 选否存成是；而整行回传
    // 又会把历史 NULL 顺手确认成 0，等于替用户做了他没做的决定。
    const assetUpdate = readAssetForUpdate(patch as Record<string, unknown>);
    if (assetUpdate.changed) patch.is_fixed_asset = assetUpdate.value;
    else delete patch.is_fixed_asset;

    // 资产/属性/单位三者只要动了一个，就按改后的整行复核一次一致性。
    // 资产身份仍是 NULL（未确认）且本次没动它时，不做资产相关判定。
    if (assetUpdate.changed || patch.sup_type !== undefined || patch.base_uom !== undefined) {
      const assetValue = assetUpdate.changed
        ? assetUpdate.value
        : (before as unknown as { is_fixed_asset: number | null }).is_fixed_asset;
      if (assetValue !== null && assetValue !== undefined) {
        const resolved = resolveNewMaterial({
          base_uom: (patch.base_uom as string) ?? before.base_uom,
          sup_type: String((patch.sup_type as string) ?? before.sup_type),
          is_fixed_asset: assetValue === 1 ? 1 : 0,
          material_name: before.mat_name,
        });
        if (patch.base_uom === undefined) patch.base_uom = resolved.unit_code;
      }
    }
    const material = service.updateMaterial(db, id, patch, { expectUpdatedAt });
    auditMaterial(db, req, 'update', before, material);
    res.json({ data: material });
  });

  // 提交申请
  router.post('/md/materials/:id/submit', (req, res) => {
    const id = idParam(req.params.id);
    const before = service.findMaterial(db, id);
    const material = service.submitMaterial(db, id);
    auditMaterial(db, req, 'submit', before, material);
    res.json({ data: material });
  });

  // 编码反传（幂等）
  router.post('/md/materials/:id/receive-code', (req, res) => {
    const id = idParam(req.params.id);
    const before = service.findMaterial(db, id);
    const material = service.receiveCode(db, id, req.body.mat_code);
    auditMaterial(db, req, 'receive_code', before, material);
    res.json({ data: material });
  });

  // 发布
  router.post('/md/materials/:id/publish', (req, res) => {
    const id = idParam(req.params.id);
    const before = service.findMaterial(db, id);
    const material = service.publishMaterial(db, id, actorOf(req));
    auditMaterial(db, req, 'publish', before, material);
    res.json({ data: material });
  });

  // 升版（强制版本切换单）
  router.post('/md/materials/:id/revise', (req, res) => {
    const id = idParam(req.params.id);
    const before = service.findMaterial(db, id);
    const material = service.reviseMaterial(db, id, { ...req.body, operator: actorOf(req) });
    auditMaterial(db, req, 'revise', before, material, req.body?.reason);
    res.json({ data: material });
  });

  // 停用
  router.post('/md/materials/:id/disable', (req, res) => {
    const id = idParam(req.params.id);
    const before = service.findMaterial(db, id);
    const material = service.disableMaterial(db, id);
    auditMaterial(db, req, 'disable', before, material, req.body?.reason);
    res.json({ data: material });
  });

  router.post('/md/materials/:id/enable', (req, res) => {
    const id = idParam(req.params.id);
    const before = service.findMaterial(db, id);
    const material = service.enableMaterial(db, id);
    auditMaterial(db, req, 'enable', before, material, req.body?.reason);
    res.json({ data: material });
  });

  // 报废
  router.post('/md/materials/:id/scrap', (req, res) => {
    const id = idParam(req.params.id);
    const before = service.findMaterial(db, id);
    const material = service.scrapMaterial(db, id);
    auditMaterial(db, req, 'scrap', before, material, req.body?.reason);
    res.json({ data: material });
  });

  return router;
}

// 包装 BOM
export function packageBomRoutes(db: Db) {
  const router = Router();

  // 创建包装 BOM 并挂接
  router.post('/md/boms/:id/package', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const packageMatId = Number(req.body?.package_mat_id);
    if (Number.isInteger(packageMatId) && packageMatId > 0) guardMaterial(db, req, packageMatId);
    const result = packageBomService.createPackageBom(db, {
      suite_bom_id: idParam(req.params.id),
      package_mat_id: req.body.package_mat_id,
      version: req.body.version,
      created_by: actorOf(req),
    });
    res.status(201).json({ data: result });
  });

  // 查询销售套件关联的包装 BOM
  router.get('/md/boms/:id/packages', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const packages = packageBomService.listPackageBoms(db, idParam(req.params.id));
    res.json({ data: packages });
  });

  // 更换包装方式
  router.post('/md/boms/:id/replace-package', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const newPackageMat = Number(req.body?.new_package_mat_id);
    if (Number.isInteger(newPackageMat) && newPackageMat > 0) guardMaterial(db, req, newPackageMat);
    const newBom = packageBomService.replacePackageBom(db, idParam(req.params.id), req.body.old_package_bom_id, req.body.new_package_mat_id, actorOf(req));
    res.status(201).json({ data: newBom });
  });

  return router;
}

 
export function reconcileRoutes(db: Db) {
  const router = Router();

  router.post('/md/reconcile', (req, res) => {
    const result = reconcileService.reconcile(db, req.body.erp_materials ?? [], subjectOf(req) ?? undefined);
    res.json({ data: result });
  });

  return router;
}

// 触发式归并
export function mergeRoutes(db: Db) {
  const router = Router();

  // 检测疑似重复
  router.get('/md/merge/candidates', (req, res) => {
    const candidates = mergeService.detectMergeCandidates(db, subjectOf(req) ?? undefined);
    res.json({ data: candidates });
  });

  // 标记黄金记录
  router.post('/md/merge/mark-golden', (req, res) => {
    mergeService.markGoldenRecord(db, req.body.golden_mat_id, req.body.merged_mat_ids, actorOf(req), subjectOf(req) ?? undefined);
    res.json({ data: { success: true } });
  });

  return router;
}

// 质量看板
export function qualityRoutes(db: Db) {
  const router = Router();

  router.get('/md/quality/metrics', (req, res) => {
    const metrics = qualityService.calculateQualityMetrics(db, subjectOf(req) ?? undefined);
    res.json({ data: metrics });
  });

  return router;
}

// 引用反查
export function usageRoutes(db: Db) {
  const router = Router();

  // 物料版本列表（只读）。表一直在写、从没读出来过 —— 见 service 里的说明。
  router.get('/md/materials/:id/versions', (req, res) => {
    res.json({ data: service.listMaterialVersions(db, idParam(req.params.id)) });
  });

  // 影响面预览：发布/升版/停用/报废前先算「会发生什么」。
  // 前端 ImpactPreview 一直调这个路径，但后端从没实现 → 被 guardWrites 拦成
  // 403「该接口尚未配置访问权限」，看上去像权限没配，实际是接口不存在。
  // 加路由的同时**必须**在 ACCESS_RULES 登记权限，否则同样会 403（这条踩过两次）。
  router.get('/md/materials/:id/impact', (req, res) => {
    const action = String(req.query.action ?? 'publish');
    res.json({ data: service.previewImpact(db, idParam(req.params.id), action) });
  });

  router.get('/md/materials/:id/usage', (req, res) => {
    const nodes = usageService.findUsage(db, idParam(req.params.id), req.query.max_depth ? Number(req.query.max_depth) : undefined);
    res.json({ data: nodes });
  });

  router.get('/md/materials/:id/usage/flat', (req, res) => {
    const nodes = usageService.findUsage(db, idParam(req.params.id), req.query.max_depth ? Number(req.query.max_depth) : undefined);
    const flat = usageService.flattenUsage(nodes);
    res.json({ data: flat });
  });

  return router;
}

// MBOM 转换
export function mbomRoutes(db: Db) {
  const router = Router();

  // EBOM 转 MBOM
  router.post('/md/boms/:id/convert-mbom', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const mbom = mbomService.convertToMbom(db, idParam(req.params.id), actorOf(req));
    res.status(201).json({ data: mbom });
  });

  // 添加辅料/损耗
  router.post('/md/boms/:id/add-auxiliary', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const auxId = Number(req.body?.child_mat_id);
    if (Number.isInteger(auxId) && auxId > 0) guardMaterial(db, req, auxId);
    const line = mbomService.addMbomAuxiliary(db, idParam(req.params.id), req.body);
    res.status(201).json({ data: line });
  });

  return router;
}

// 物料变更单
export function materialChangeRoutes(db: Db) {
  const router = Router();

  // 创建变更单
  router.post('/md/materials/:id/change', (req, res) => {
    const change = materialChangeService.createMaterialChange(db, idParam(req.params.id), {
      change_type: req.body.change_type,
      before_value: req.body.before_value,
      after_value: req.body.after_value,
      reason: req.body.reason,
      operator: actorOf(req),
    });
    res.status(201).json({ data: change });
  });

  // 查询变更单
  router.get('/md/material-changes/:id', (req, res) => {
    const change = materialChangeService.findMaterialChange(db, idParam(req.params.id));
    res.json({ data: change });
  });

  // 查询物料的变更单列表
  router.get('/md/materials/:id/changes', (req, res) => {
    const changes = materialChangeService.listMaterialChanges(db, idParam(req.params.id));
    res.json({ data: changes });
  });

  // 执行变更单
  router.post('/md/material-changes/:id/execute', (req, res) => {
    materialChangeService.executeMaterialChange(db, idParam(req.params.id), actorOf(req));
    res.json({ data: { success: true } });
  });

  return router;
}

// 审计日志
export function auditRoutes(db: Db) {
  const router = Router();

  router.get('/md/audit/:entityType/:entityId', (req, res) => {
    const entries = auditService.listAudit(db, req.params.entityType, idParam(req.params.entityId));
    res.json({ data: entries });
  });

  router.get('/md/audit', (req, res) => {
    const entries = auditService.recentAudit(db, req.query.limit ? Number(req.query.limit) : undefined, subjectOf(req) ?? undefined);
    res.json({ data: entries });
  });

  return router;
}

// BOM 变更单
export function bomChangeRoutes(db: Db) {
  const router = Router();

  // 创建变更单
  router.post('/md/boms/:id/change', (req, res) => {
    const change = bomChangeService.createBomChange(db, idParam(req.params.id), req.body.reason, actorOf(req));
    res.status(201).json({ data: change });
  });

  // 查询变更单
  router.get('/md/bom-changes/:id', (req, res) => {
    const change = bomChangeService.findBomChange(db, idParam(req.params.id));
    res.json({ data: change });
  });

  // 查询 BOM 的变更单列表
  router.get('/md/boms/:id/changes', (req, res) => {
    const changes = bomChangeService.listBomChanges(db, idParam(req.params.id));
    res.json({ data: changes });
  });

  // 执行变更单
  router.post('/md/bom-changes/:id/execute', (req, res) => {
    const newBom = bomChangeService.executeBomChange(db, idParam(req.params.id), actorOf(req));
    res.status(201).json({ data: newBom });
  });

  return router;
}

// 套件展开
export function suiteRoutes(db: Db) {
  const router = Router();

  // 展开套件
  router.get('/md/boms/:id/expand-suite', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const items = suiteService.expandSuite(db, idParam(req.params.id));
    res.json({ data: items });
  });

  // 齐套检查
  router.post('/md/boms/:id/check-suite', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const result = suiteService.checkSuiteSufficiency(db, idParam(req.params.id), req.body.stock_data);
    res.json({ data: result });
  });

  return router;
}

// Windows 式交互支撑
export function interactionRoutes(db: Db) {
  const router = Router();

  // ========== 剪贴板 ==========
  router.get('/md/clipboard', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    const items = clipboardService.getClipboard(db, userId);
    res.json({ data: items });
  });

  router.post('/md/clipboard/copy', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    const items = clipboardService.copyToClipboard(db, userId, req.body.items, req.body.append ?? false);
    res.json({ data: items });
  });

  router.post('/md/clipboard/cut', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    const items = clipboardService.cutToClipboard(db, userId, req.body.items);
    res.json({ data: items });
  });

  router.post('/md/clipboard/clear', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    clipboardService.clearClipboard(db, userId);
    res.json({ data: { success: true } });
  });

  router.post('/md/clipboard/remove', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    clipboardService.removeFromClipboard(db, userId, req.body.item_type, req.body.item_id);
    res.json({ data: { success: true } });
  });

  // ========== 列配置 ==========
  router.get('/md/view-configs/:viewKey', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    const configs = viewConfigService.listViewConfigs(db, userId, req.params.viewKey);
    res.json({ data: configs });
  });

  router.get('/md/view-configs/:viewKey/default', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    const config = viewConfigService.getDefaultViewConfig(db, userId, req.params.viewKey);
    res.json({ data: config });
  });

  router.post('/md/view-configs/:viewKey', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    const config = viewConfigService.saveViewConfig(db, userId, req.params.viewKey, req.body.name, req.body.config, req.body.is_default ?? false);
    res.json({ data: config });
  });

  router.delete('/md/view-configs/:id', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    viewConfigService.deleteViewConfig(db, userId, idParam(req.params.id));
    res.json({ data: { success: true } });
  });

  // ========== 布局偏好 ==========
  router.get('/md/layout/:layoutKey', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    const pref = viewConfigService.getLayoutPref(db, userId, req.params.layoutKey);
    res.json({ data: pref });
  });

  router.post('/md/layout/:layoutKey', (req, res) => {
    const userId = (req as any).user?.id ?? 1;
    viewConfigService.setLayoutPref(db, userId, req.params.layoutKey, req.body.value);
    res.json({ data: { success: true } });
  });

  // ========== 行内编辑 ==========
   
  // 原来这条路由直接写库、不写审计，是"已发布物料被无痕改写"的入口之一。
  router.patch('/md/materials/:id/inline', (req, res) => {
    const id = idParam(req.params.id);
    const expectUpdatedAt = req.body?.expected_updated_at ?? req.header('if-unmodified-since') ?? undefined;
    const before = service.findMaterial(db, id);
    const result = bulkService.inlineEditMaterial(db, id, req.body?.field, req.body?.value, { expectUpdatedAt });
    const after = service.findMaterial(db, id);
    auditMaterial(db, req, 'inline_update', before, after, req.body?.reason);
    res.json({ data: result });
  });

  // ========== 批量操作 ==========
  // 批量保持整批原子；服务层在写入前逐行预检，有拒绝项时抛结构化 409（errors 逐行说明）。
  router.post('/md/materials/bulk-update', (req, res) => {
    const ids: number[] = Array.isArray(req.body?.ids)
      ? req.body.ids.map((raw: unknown) => Number(raw)).filter((id: number) => Number.isInteger(id) && id > 0)
      : [];
    const before = new Map<number, unknown>();
    for (const id of ids) before.set(id, service.findMaterial(db, id));

    const result = bulkService.bulkUpdateMaterials(db, req.body?.ids, req.body?.updates, {
      expectUpdatedAt: req.body?.expected_updated_at,
      subject: subjectOf(req) ?? undefined,
    });

    for (const id of new Set(result.map((row) => row.id))) {
      auditMaterial(db, req, 'bulk_update', before.get(id) ?? null, service.findMaterial(db, id), req.body?.reason);
    }
    res.json({ data: result });
  });

  router.post('/md/materials/bulk-move', (req, res) => {
    const ids: number[] = Array.isArray(req.body?.ids)
      ? req.body.ids.map((raw: unknown) => Number(raw)).filter((id: number) => Number.isInteger(id) && id > 0)
      : [];
    const before = new Map<number, unknown>();
    for (const id of ids) before.set(id, service.findMaterial(db, id));

    const result = bulkService.bulkMoveCategory(db, req.body?.ids, req.body?.new_group_id, {
      expectUpdatedAt: req.body?.expected_updated_at,
      subject: subjectOf(req) ?? undefined,
    });

    for (const id of new Set(result.map((row) => row.id))) {
      auditMaterial(db, req, 'bulk_move', before.get(id) ?? null, service.findMaterial(db, id), req.body?.reason);
    }
    res.json({ data: { success: true, changed: result } });
  });

  // ========== 另存为新物料 ==========
  router.post('/md/materials/:id/save-as', (req, res) => {
    const result = saveAsService.saveAsNewMaterial(db, idParam(req.params.id), {
      copyRelations: req.body.copy_relations ?? 'none',
      newName: req.body.new_name,
      created_by: actorOf(req),
    });
    res.status(201).json({ data: result });
  });

  // ========== BOM 粘贴引用 ==========
  router.post('/md/boms/:id/paste-references', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const subject = subjectOf(req);
    const ids = Array.isArray(req.body?.material_ids) ? req.body.material_ids.map(Number) : [];
    if (subject && unreadableAmong(db, subject, 'material', ids).length) rejectUnreadable('batch');
    const lines = saveAsService.pasteReferencesToBom(db, idParam(req.params.id), req.body.material_ids);
    res.status(201).json({ data: lines });
  });

  // ========== 树操作 ==========
  router.get('/md/categories/:id/expand-all', (req, res) => {
    const nodes = treeOpsService.expandAll(db, req.params.id === 'null' ? null : idParam(req.params.id), req.query.max_depth ? Number(req.query.max_depth) : undefined);
    res.json({ data: nodes });
  });

  router.post('/md/materials/:id/drag-move', (req, res) => {
    const id = idParam(req.params.id);
    const before = service.findMaterial(db, id);
    const change = treeOpsService.dragMoveMaterial(db, id, req.body?.new_group_id);
    auditMaterial(db, req, 'drag_move', before, service.findMaterial(db, id), req.body?.reason);
    res.json({ data: { success: true, ...change } });
  });

  router.get('/md/materials/:id/can-paste', (req, res) => {
    const allowed = treeOpsService.canPasteToLocation(db, idParam(req.params.id), Number(req.query.target_group_id));
    res.json({ data: { allowed } });
  });

  return router;
}

// 独立搜索模块
export function searchRoutes(db: Db) {
  const router = Router();

  router.get('/md/search', (req, res) => {
    const result = searchMaterials(db, {
      keyword: req.query.keyword as string | undefined,
      mat_code: req.query.mat_code as string | undefined,
      drawing_no: req.query.drawing_no as string | undefined,
      mat_name: req.query.mat_name as string | undefined,
      mat_spec: req.query.mat_spec as string | undefined,
      mat_type: req.query.mat_type as string | undefined,
      code_prefix: req.query.code_prefix as string | undefined,
      mat_group_id: req.query.mat_group_id ? Number(req.query.mat_group_id) : undefined,
      ctrl_level: req.query.ctrl_level as string | undefined,
      lc_stage: req.query.lc_stage as string | undefined,
      sup_type: req.query.sup_type as string | undefined,
      is_key_part: req.query.is_key_part === 'true' ? true : req.query.is_key_part === 'false' ? false : undefined,
      only_active: req.query.only_active !== 'false',
      page: req.query.page ? Number(req.query.page) : undefined,
      size: req.query.size ? Number(req.query.size) : undefined,
    }, subjectOf(req) ?? undefined);
    res.json({ data: result });
  });

  return router;
}

 
function guardBomTree(db: Db, req: Request, bomId: number): void {
  const subject = subjectOf(req);
  if (!subject) return;
  // D2：权限集合 = 端点实际返回的数据集（父项 + 本 BOM 直接子件），不跨版本、不扫后代
  assertBomTreeReadable(db, subject, bomId, bomDirectMaterialIds(db, bomId));
}

/** 校验/发布额外会把环路上的物料名写进错误信息，所以这批 id 也要判 */
function guardBomTreeWithCycle(db: Db, req: Request, bomId: number): void {
  const subject = subjectOf(req);
  if (!subject) return;
  const ids = [...bomDirectMaterialIds(db, bomId), ...bomService.bomCycleMaterialIds(db, bomId)];
  assertBomTreeReadable(db, subject, bomId, ids);
}

 
function guardMaterial(db: Db, req: Request, materialId: number): void {
  const subject = subjectOf(req);
  if (!subject) return;
  assertEntityReadable(db, subject, 'material', materialId);
}

// BOM 域
export function bomRoutes(db: Db, retireLegacyCreation = false) {
  const router = Router();

  // 创建 BOM
  // 按父项查 BOM 列表：界面从物料台账打开 BOM 时先用它找，找不到再建
  router.get('/md/boms', (req, res) => {
    const parentId = Number(req.query.parent_mat_id);
    if (!parentId) throw AppError.badRequest('缺少 parent_mat_id');
    guardMaterial(db, req, parentId);
    res.json({ data: bomService.listBomsByParent(db, parentId) });
  });

  router.post('/md/boms', (req, res) => {
    // The pilot authors structure on a material revision. Retire legacy header creation
    // before either folder branch can write a header or an ownership reference.
    if (retireLegacyCreation) {
      throw new AppError(410, '旧物料台账已关闭 BOM 建档', '请从物料文件夹选择要维护的草稿版本，在该版本的 BOM 中新增子件。', undefined, 'LEGACY_MATERIAL_BOM_CREATE_RETIRED');
    }
    const parentId = Number(req.body?.parent_mat_id);
    if (Number.isInteger(parentId) && parentId > 0) guardMaterial(db, req, parentId);

     
     
    const folderId = parseFolderId(req.body?.folder_id);
    const policy = bomOwnershipPolicy(req.app.locals.config as Partial<AppConfig> | undefined);
    if (folderId === null) {
      if (policy === 'require') {
        throw AppError.badRequest(
          '新建 BOM 必须选择一个管理目录：请选择资料库中已绑定项目、且你有「新增/读取/编辑」权限的目录。'
          + '（本轮由 MD_BOM_OWNERSHIP=require 启用；不选目录的旧接口行为只在兼容模式下保留）',
        );
      }
      const result = bomService.createBom(db, req.body);
      res.status(201).json({ data: result });
      return;
    }

    const { userId, actorName } = requireActor(req);
    const requestId = requireRequestId(req.body?.request_id);
    const result = createBomInManagedFolder(db, {
      userId, actorName, entryPoint: 'POST /md/boms', folderId, requestId, body: req.body ?? {},
    });
    res.status(201).json({
      data: result.bom,
      meta: {
        folder_id: result.folder_id, project_id: result.project_id,
        ref_id: result.ref_id, request_id: result.request_id, replayed: result.replayed,
      },
    });
  });

  /**
   * 父物料的管理目录（新建 BOM 时"预填"用）。
   *
   * 只返回 id，不返回目录名；父物料没有锚点就返回 null——**不猜**、
   * 也不拿别的物料或父项的上级去凑一个。真正的判权在创建时做。
   */
  router.get('/md/ownership/materials/:id/folder', (req, res) => {
    const materialId = idParam(req.params.id);
    guardMaterial(db, req, materialId);
    const anchor = findObjectAnchor(db, 'material', materialId);
    res.json({ data: anchor
      ? { object_type: 'material', object_id: materialId, project_id: anchor.project_id, folder_id: anchor.managed_folder_id }
      : { object_type: 'material', object_id: materialId, project_id: null, folder_id: null } });
  });

  // 查询 BOM
  router.get('/md/boms/:id', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const result = bomService.findBom(db, idParam(req.params.id));
    res.json({ data: result });
  });

  // 查询 BOM 行
  router.get('/md/boms/:id/lines', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const lines = bomService.listBomLines(db, idParam(req.params.id));
    res.json({ data: lines });
  });

  // 添加 BOM 行（同层重复自动合并）
  // 子件可以用 child_mat_id 指定，也可以直接给 mat_code —— 后者对应"手上拿着清单直接敲料号"的场景
  router.post('/md/boms/:id/lines', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    // 新加的子件本身也必须可读：否则等于用"加一行"试探不可读物料的编码是否存在
    const childId = Number(req.body?.child_mat_id);
    if (Number.isInteger(childId) && childId > 0) guardMaterial(db, req, childId);
    const code = String(req.body?.mat_code ?? '').trim();
    if (code) {
      const found = bomService.findMaterialByCode(db, code);
      if (found?.id) guardMaterial(db, req, Number(found.id));
    }
    const line = bomService.addBomLine(db, idParam(req.params.id), req.body);
    res.status(201).json({ data: line });
  });

  // 修改一行：数量 / 损耗率 / 位号 / 备注 / 单位 / 指定子件版本
  router.patch('/md/boms/:id/lines/:lineId', (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const line = bomService.updateBomLine(
      db, idParam(req.params.id), idParam(req.params.lineId), req.body,
    );
    res.json({ data: line });
  });

  // 删除一行（连同其下所有层级）
  router.delete('/md/boms/:id/lines/:lineId', (req, res) => {
    const expected = req.body?.expected_updated_at ?? req.query.expected_updated_at ?? req.header('if-unmodified-since');
    if (expected !== undefined && typeof expected !== 'string') throw AppError.badRequest('BOM 版本戳格式错误');
    guardBomTree(db, req, idParam(req.params.id));
    const result = bomService.deleteBomLine(db, idParam(req.params.id), idParam(req.params.lineId), expected);
    res.json({ data: result });
  });

  // 六项必检
  router.get('/md/boms/:id/validate', (req, res) => {
    guardBomTreeWithCycle(db, req, idParam(req.params.id));
    const result = bomService.validateBom(db, idParam(req.params.id));
    res.json({ data: result });
  });

  // 发布 BOM
  router.post('/md/boms/:id/publish', (req, res) => {
    guardBomTreeWithCycle(db, req, idParam(req.params.id));
    const result = bomService.publishBom(db, idParam(req.params.id), actorOf(req));
    res.json({ data: result });
  });

  // 导出 BOM Excel（组合层级）
  router.get('/md/boms/:id/export-excel', asyncHandler(async (req, res) => {
    guardBomTree(db, req, idParam(req.params.id));
    const buffer = await exportBomToExcel(db, idParam(req.params.id));
    const fileName = `bom-${idParam(req.params.id)}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    trackTransfer(req,res,{kind:'other-export',source:'物料导出'});
    res.send(buffer);
  }));

  return router;
}

// 物料申请单
export function reqRoutes(db: Db) {
  const router = Router();

  /**
   * 查询申请单列表（C3）：**只返回当前主体可读的单据**。
   *
   * 旧实现无条件 `SELECT *`：只要登录就能看到所有项目的申请单标题、申请人、
   * 项目号与状态。单据量小，逐条判定够用；判据与详情/导出同源（`canReadReq`）。
   */
  router.get('/md/reqs', (req, res) => {
    const subject = subjectOf(req);
    const all = reqService.listReqs(db);
    if (!subject) return res.json({ data: [] });
    const visible = all.filter((item) => canReadReq(db, subject, loadReqScope(db, item.id)));
    res.json({ data: visible });
  });

  // 创建申请单
  router.post('/md/reqs', (req, res) => {
    const subject = subjectOf(req);
     
     
    const policy = (req.app.locals.config as { reqFolderPolicy?: string } | undefined)?.reqFolderPolicy ?? 'compat';
    const defaultFolderId = req.body?.default_folder_id === undefined || req.body?.default_folder_id === null
      ? null : Number(req.body.default_folder_id);
    if (policy === 'require' && !defaultFolderId) {
      throw AppError.badRequest('新建申请单必须选择默认管理目录：请选择一个已绑定项目、且你有新增/读取/编辑权限的目录');
    }
    const result = reqService.createReq(db, {
      ...req.body,
      default_folder_id: defaultFolderId,
      applicant_user_id: subject?.userId ?? null,
    });
    res.status(201).json({ data: result });
  });

  // 查询申请单
  router.get('/md/reqs/:id', (req, res) => {
    const subject = subjectOf(req);
    if (!subject) throw AppError.forbidden('无权访问该申请单');
    const scope = assertReqVisible(db, subject, idParam(req.params.id));
    res.json({ data: scope.req });
  });

  /**
   * 收号/落料状态（只读，CP1）。
   *
   * 页面刷新/重开都从这里恢复，不靠前端缓存；权限与明细一致（整单可读才给）。
   */
  router.get('/md/reqs/:id/receipt-status', (req, res) => {
    const subject = subjectOf(req);
    if (!subject) throw AppError.forbidden('无权访问该申请单');
    res.json({ data: describeReqReceiptStatus(db, subject, idParam(req.params.id)) });
  });

  // 查询申请单明细
  router.get('/md/reqs/:id/lines', (req, res) => {
    const subject = subjectOf(req);
    if (!subject) throw AppError.forbidden('无权访问该申请单');
    const scope = assertReqVisible(db, subject, idParam(req.params.id));
    res.json({ data: scope.lines });
  });

  // 审核申请单
  router.post('/md/reqs/:id/review', (req, res) => {
    const { userId } = requireActor(req);
    const scope = { userId };
    const reqId = idParam(req.params.id);
    assertReqOperable(db, scope, loadReqScope(db, reqId));
    const result = reqService.reviewReq(db, reqId, actorOf(req), req.body.approved, req.body.reason, scope);
    res.json({ data: result });
  });

  // 标记导出（必须绑定已生成的基础表快照，见 req.ts#markExported）
  router.post('/md/reqs/:id/export', (req, res) => {
    const subject = subjectOf(req);
    if (!subject) throw AppError.forbidden('无权操作该申请单');
    const reqId = idParam(req.params.id);
    assertReqOperable(db, subject, loadReqScope(db, reqId));
    const result = reqService.markExported(db, reqId);
    res.json({ data: result });
  });

  // 基础表导出的体检：**只读**，不写状态、不生成文件。
  //
  // 存在的理由只有一个：分类缺映射时，用户需要看到"哪一行、PLM 那边叫什么、
  // 为什么不能确定"。这些塞不进一条 toast；而组织表早就有 preview，这张表没有，
  // 结果用户只能靠"下载失败"这一条消息猜。与组织表 preview 对称，同样只读。
  router.get('/md/reqs/:id/export-base-preview', (req, res) => {
    const subject = subjectOf(req);
    if (!subject) throw AppError.forbidden('无权访问该申请单');
    assertReqVisible(db, subject, idParam(req.params.id));
    res.json({ data: describeBaseExport(db, idParam(req.params.id)) });
  });

  // 导出 Excel
  router.get('/md/reqs/:id/export-excel', asyncHandler(async (req, res) => {
    const reqId = idParam(req.params.id);
    const subject = subjectOf(req);
    if (!subject) throw AppError.forbidden('无权访问该申请单');
    assertReqVisible(db, subject, reqId);
     
    const snapshot = await getOrCreateBaseSnapshot(db, reqId, subject, actorOf(req));
    if (!snapshot.buffer) {
      // C5：旧批次没有快照 → 不伪造新文件，明确告知并给出可核验的旧映射要求
      throw AppError.conflict(
        '该批次缺少导出快照（升级前导出的旧批次）。系统不会伪造原文件：'
        + '请用原回执按原申请行号逐行核对；回执必须带 line_no，缺失或歧义时整批不处理。',
      );
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="material-import-${reqId}.xlsx"; filename*=UTF-8''${encodeURIComponent(`物料导入_${reqId}.xlsx`)}`);
    res.setHeader('X-Export-Snapshot', snapshot.reused ? 'reused' : 'created');
    if (snapshot.batchNo) res.setHeader('X-Export-Batch', snapshot.batchNo);
    if (snapshot.reused) res.setHeader('X-Export-Hint', encodeURIComponent('同一份快照：仅供查阅，勿重复导入发号'));
    trackTransfer(req,res,{kind:'other-export',source:'物料引入'});
    res.send(snapshot.buffer);
  }));

  // 组织公共信息表（23 列）：编码回传之后才可能生成
  //
  // 与基础表（50 列）分开两条接口，因为它们在 ERP 里是两次导入：
  // 基础表发号 → 编码回传 → 组织表按编码补组织信息。
  // 权限沿用申请单可读（与基础表导出同一条件），不为方便另开一条宽口径。
  router.get('/md/reqs/:id/export-org-preview', (req, res) => {
    const subject = subjectOf(req);
    if (!subject) throw AppError.forbidden('无权访问该申请单');
    assertReqVisible(db, subject, idParam(req.params.id));
    res.json({ data: describeReqOrgExport(db, idParam(req.params.id)) });
  });

  router.get('/md/reqs/:id/export-org-excel', asyncHandler(async (req, res) => {
    const subject = subjectOf(req);
    if (!subject) throw AppError.forbidden('无权访问该申请单');
    assertReqVisible(db, subject, idParam(req.params.id));
    const buffer = await exportReqOrgExcel(db, idParam(req.params.id), subject);
    const fileName = `material-org-${idParam(req.params.id)}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(`物料组织公共信息_${idParam(req.params.id)}.xlsx`)}`);
    trackTransfer(req,res,{kind:'other-export',source:'物料导出'});
    res.send(buffer);
  }));

  // 编码反传
  router.post('/md/req-lines/:id/receive-code', (req, res) => {
    const { userId, actorName } = requireActor(req);
     
    // 号先落、料后落，落料失败时号仍保留，重试同号即可。
    const result = receiveAndMaterializeLine(db, {
      lineId: idParam(req.params.id),
      code: String(req.body?.mat_code ?? ''),
      subject: { userId } as ReceiptSubject,
      operatorName: actorName,
    });
    res.json({ data: result.line, meta: result.result });
  });

  // 收号（记账，不建料）：单条与整批两个入口
  router.post('/md/req-lines/:id/receipt', (req, res) => {
    const { userId, actorName } = requireActor(req);
    const outcome = issueReceipt(db, {
      lineId: idParam(req.params.id),
      code: String(req.body?.issued_code ?? req.body?.mat_code ?? ''),
      subject: { userId } as ReceiptSubject,
      operatorName: actorName,
    });
    if (outcome.kind === 'legacy_success') {
      // 历史已成功：只确认既有事实，不补造账本、不新建物料
      res.status(200).json({
        data: {
          line_id: outcome.lineId, issued_code: outcome.code,
          material_id: outcome.materialId, legacy: true,
        },
      });
      return;
    }
    res.status(201).json({ data: outcome.receipt });
  });

  router.post('/md/reqs/:id/receipts', (req, res) => {
    const { userId, actorName } = requireActor(req);
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const result = commitReceiptBatch(db, {
      reqId: idParam(req.params.id),
      rows: rows.map((row: Record<string, unknown>) => ({
        rowNo: Number(row.row_no ?? row.rowNo),
        code: String(row.code ?? ''),
        lineNo: row.line_no === undefined ? undefined : Number(row.line_no),
      })),
      fileSha256: String(req.body?.file_sha256 ?? ''),
      fileName: String(req.body?.file_name ?? ''),
      subject: { userId } as ReceiptSubject,
      operatorName: actorName,
    });
    res.status(201).json({ data: result });
  });

  /**
   * 补改未落料行的目标目录（C2）。
   *
   * 权限：`erp.confirm`（guardWrites）+ 单据操作授权；目录侧再要三项能力。
   * 已落料的行不可改（物料已经建在某个目录里，搬家属于治理动作）。
   * 只改目录指针：不动快照、不改号、不重发。
   */
  router.patch('/md/reqs/:id/lines/:lineId/folder', (req, res) => {
    const { userId, actorName } = requireActor(req);
    const subject = { userId };
    const reqId = idParam(req.params.id);
    assertReqOperable(db, subject, loadReqScope(db, reqId));
    const result = reqService.setLineTargetFolder(db, {
      reqId,
      lineId: idParam(req.params.lineId),
      folderId: Number(req.body?.folder_id),
      reason: String(req.body?.reason ?? ''),
      subject,
      operatorName: actorName,
    });
    res.json({ data: { line: result.line, before: result.before, after: result.after } });
  });

   
  const receiptUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_RECEIPT_BYTES, files: 1 },
  });

  router.post('/md/reqs/:id/receipt-file/preview', receiptUpload.single('file'), asyncHandler(async (req, res) => {
    if (!req.file) throw AppError.badRequest('请选择回执文件（.xlsx）');
    const { userId } = requireActor(req);
    const subject = { userId };
    const reqId = idParam(req.params.id);
    const scope = loadReqScope(db, reqId);
    // 预览也要收号权限：回执里是 ERP 编码，能看到就该有 erp.confirm
    assertReceiptOperator(db, subject, scope);

    const parsed = await parseReceiptWorkbook(req.file.buffer);
    const snapshot = readExportSnapshot(db, reqId);
    const { matched, external } = matchReceiptRows(scope.lines, parsed.rows, {
      reqNo: String(scope.req.req_no ?? ''),
      batchNo: snapshot?.batch_no ?? null,
    });

    /**
     * 回执带了单据号且与本单不符：**整份文件拒绝**。
     * 这不是"某几行不匹配"，而是拿错了文件；逐行放过只会把别的单据的号写进来。
     */
    if (matched.identity.kind === 'mismatch') {
      throw AppError.conflict(
        `回执上的申请单号/批次号「${matched.identity.value}」与本单（${scope.req.req_no}`
        + `${snapshot ? `，导出批次 ${snapshot.batch_no}` : '，无导出批次'}）不一致：`
        + '这份文件不是本单的回执，整份未处理。请确认导出的是哪张单。',
      );
    }

    const fileSha256 = createHash('sha256').update(req.file.buffer).digest('hex');
    const preview = createPreview({
      userId,
      reqId,
      fileSha256,
      snapshotId: snapshot?.id ?? null,
      snapshotKey: snapshotKeyOf(snapshot?.batch_no ?? null, snapshot?.mapping ?? null),
      identity: matched.identity,
      rows: matched.rows.map((row) => ({
        excel_row: row.excel_row,
        kind: row.kind,
        lineId: row.line_id,
        candidateIds: row.candidates.map((candidate) => candidate.line_id),
        evidence: row.message,
      })),
    });

    const identityWarning = matched.identity.kind === 'inconsistent'
      ? [`回执里的单据号不一致（${matched.identity.values.join('、')}）：按"无批次身份"处理，所有行都需人工确认。`]
      : [];

    res.json({
      data: {
        preview_id: preview.id,
        expires_at: new Date(preview.expires_at).toISOString(),
        file_name: req.file.originalname,
        file_sha256: fileSha256,
        sheet_name: parsed.sheet_name,
        header_row: parsed.header_row,
        identity: matched.identity,
        rows: matched.rows,
        summary: matched.summary,
        ignored: [...parsed.ignored, ...external],
        ignored_sheets: parsed.ignored_sheets,
        warnings: [...parsed.warnings, ...identityWarning],
        archive: {
          entries: parsed.archive.entries,
          total_uncompressed: parsed.archive.total_uncompressed,
        },
        status: scope.req.status,
        can_commit: scope.req.status === 'exported',
      },
    });
  }));

   
  router.post('/md/reqs/:id/receipt-file/commit', receiptUpload.single('file'), asyncHandler(async (req, res) => {
    if (!req.file) throw AppError.badRequest('请选择回执文件（.xlsx）');
    const { userId, actorName } = requireActor(req);
    const subject = { userId };
    const reqId = idParam(req.params.id);
    const scope = loadReqScope(db, reqId);
    assertReceiptOperator(db, subject, scope);
    if (scope.req.status !== 'exported') {
      throw AppError.conflict('仅已导出的申请单可接收编码：请先完成基础表下载与「确认已导出」');
    }

    const previewId = String(req.body.preview_id ?? '').trim();
    if (!previewId) {
      throw AppError.badRequest('缺少预览编号：请先解析回执并逐行核对，确认后再入账（不能用旧确认或直接提交）');
    }
    const preview = getPreview(previewId);
    if (!preview) {
      throw AppError.conflict('预览已失效（超过 30 分钟或服务已重启）：请重新解析文件并核对后再确认');
    }

    const fileSha256 = createHash('sha256').update(req.file.buffer).digest('hex');
    const snapshot = readExportSnapshot(db, reqId);
    assertPreviewBinding(preview, {
      userId,
      reqId,
      fileSha256,
      snapshotId: snapshot?.id ?? null,
      snapshotKey: snapshotKeyOf(snapshot?.batch_no ?? null, snapshot?.mapping ?? null),
    });

    const parsed = await parseReceiptWorkbook(req.file.buffer);
    const { matched } = matchReceiptRows(scope.lines, parsed.rows, {
      reqNo: String(scope.req.req_no ?? ''),
      batchNo: snapshot?.batch_no ?? null,
    });
    const currentByRow = new Map(matched.rows.map((row) => [row.excel_row, row]));

    let mapping: Array<{ excel_row: number; line_id: number; confirmed?: boolean }>;
    try {
      mapping = JSON.parse(String(req.body.mapping ?? '[]')) as typeof mapping;
    } catch {
      throw AppError.badRequest('确认映射不是有效的 JSON');
    }
    if (!Array.isArray(mapping) || mapping.length === 0) {
      throw AppError.badRequest('没有确认任何行：请先预览并勾选要入账的行');
    }

    const problems: string[] = [];
    const seenLine = new Set<number>();
    const rows: BatchRow[] = [];
    const confirmedRows: Array<{ rowNo: number; lineId: number; kind: string; evidence: string }> = [];

    for (const item of mapping) {
      const excelRow = Number(item.excel_row);
      const lineId = Number(item.line_id);
      const allowance = preview.allowed.get(excelRow);
      if (!allowance) {
        problems.push(`第 ${excelRow} 行不在这次预览里：换过文件或换过单据请重新解析`);
        continue;
      }
      if (!allowance.lineIds.length) {
        problems.push(`第 ${excelRow} 行在预览里已标记为不可入账（${allowance.kind}）：${allowance.evidence}`);
        continue;
      }
      if (!allowance.lineIds.includes(lineId)) {
        problems.push(`第 ${excelRow} 行与预览核对结果不一致：只能选预览里列出的明细`);
        continue;
      }
      const current = currentByRow.get(excelRow);
      if (!current || !['strong', 'confirm', 'ambiguous'].includes(current.kind)) {
        problems.push(`第 ${excelRow} 行当前复核结论已变化（${current?.kind ?? '不存在'}）：请重新解析后再确认`);
        continue;
      }
      const currentAllowed = current.line_id ? [current.line_id] : current.candidates.map((candidate) => candidate.line_id);
      if (!currentAllowed.includes(lineId)) {
        problems.push(`第 ${excelRow} 行当前复核不支持所选明细：请重新解析后再确认`);
        continue;
      }
      if (allowance.kind !== 'strong' && item.confirmed !== true) {
        problems.push(`第 ${excelRow} 行未经人工确认：非「批次身份已核验」的行必须逐行勾选确认`);
        continue;
      }
      if (seenLine.has(lineId)) { problems.push(`明细 ${lineId} 被回执多行指向`); continue; }
      seenLine.add(lineId);
      rows.push({ rowNo: excelRow, code: current.code, lineId });
      confirmedRows.push({ rowNo: excelRow, lineId, kind: allowance.kind, evidence: allowance.evidence });
    }
    if (problems.length) {
      throw AppError.badRequest(`回执未入账（共 ${problems.length} 处）：\n${problems.slice(0, 40).join('\n')}`);
    }

    const result = commitReceiptBatch(db, {
      reqId, rows, fileSha256, fileName: req.file.originalname, subject, operatorName: actorName,
      confirmation: {
        previewId,
        fileSha256,
        snapshotId: snapshot?.id ?? null,
        confirmedRows,
      },
    });

    // 如实报告"没入账的行"：用户没选的、以及本来就不能入账的，分别列出，不混成一句"零写"
    const selectedRows = new Set(rows.map((row) => row.rowNo));
    const notCommittable = matched.rows
      .filter((row) => row.kind === 'conflict' || row.kind === 'unmatched' || row.kind === 'duplicate')
      .map((row) => ({ excel_row: row.excel_row, kind: row.kind, reason: row.message }));
    const skippedByUser = matched.rows
      .filter((row) => !selectedRows.has(row.excel_row)
        && !['conflict', 'unmatched', 'duplicate'].includes(row.kind))
      .map((row) => row.excel_row);

    res.status(201).json({
      data: result,
      meta: {
        preview_id: previewId,
        file_sha256: fileSha256,
        mapped: rows.length,
        skipped_by_user: skippedByUser.length,
        skipped_rows: skippedByUser,
        not_committable: notCommittable,
        ignored: [...parsed.ignored],
        ignored_sheets: parsed.ignored_sheets,
      },
    });
  }));

  // 落料（第二段）：可重试，权限先于幂等
  router.post('/md/req-lines/:id/materialize', (req, res) => {
    const { userId, actorName } = requireActor(req);
    const result = materializeLine(db, {
      lineId: idParam(req.params.id),
      subject: { userId } as ReceiptSubject,
      operatorName: actorName,
    });
    res.json({ data: result });
  });

  return router;
}

// 值域字典
export function dictRoutes(db: Db) {
  const router = Router();

  router.get('/md/dicts', (_req, res) => {
    const dicts = listDicts(db);
    res.json({ data: dicts });
  });

  router.get('/md/dicts/:code/items', (req, res) => {
    const items = getDictItems(db, req.params.code);
    res.json({ data: items });
  });

  return router;
}

// 分类树
export function categoryRoutes(db: Db) {
  const router = Router();

  router.get('/md/categories/tree', (_req, res) => {
    const tree = listCategoryTree(db);
    res.json({ data: tree });
  });

  router.get('/md/categories/children', (req, res) => {
    const parentId = req.query.parent_id ? Number(req.query.parent_id) : null;
    const children = getChildren(db, parentId);
    res.json({ data: children });
  });

   
  // 默认 dry-run：只有显式传 commit:true 才写库 —— 分类树错挂比没有树更难收拾。
  // 注意：本接口**不推导也不修改财务大类**，分类编码首位不等于财务大类（如根节点 10 半成品）。
  router.post('/md/categories/import', (req, res) => {
    const commit = req.body?.commit === true;
    const rows = Array.isArray(req.body?.nodes) ? req.body.nodes : [];
    const result = importCategoryTree(db, rows, commit);
    res.json({ data: result });
  });

  router.post('/md/categories', (req, res) => {
    const node = createNode(db, req.body);
    res.status(201).json({ data: node });
  });

  router.patch('/md/categories/:id', (req, res) => {
    updateNode(db, idParam(req.params.id), req.body.node_name);
    res.json({ data: { success: true } });
  });

  router.delete('/md/categories/:id', (req, res) => {
    deleteNode(db, idParam(req.params.id));
    res.json({ data: { success: true } });
  });

  router.post('/md/categories/:id/move', (req, res) => {
    moveNode(db, idParam(req.params.id), req.body.new_parent_id);
    res.json({ data: { success: true } });
  });

  return router;
}

 
export function outboxRoutes(db: Db) {
  const router = Router();

   
  const requireOutbound = () => {
    if (!outboundStatus().enabled) denyOutbound();
  };

  // 每次触碰队列都再核一遍：旧排队记录、以及"身份不可确定"的条目同样不得外发
  const quarantine = () => {
    try {
      return quarantineProtectedOutbox(db, defaultOutboxRoot());
    } catch {
      // 隔离失败不能把读取整个打断：队列本身仍按"只列 pending"工作
      return null;
    }
  };

  // 待归档清单：默认带上 content，方便执行方一次性拿全
  router.get('/sync/outbox', (req, res) => {
    requireOutbound();
    quarantine();
    const root = defaultOutboxRoot();
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const withContent = String(req.query.with_content ?? '1') !== '0';
    const items = listOutbox(root, Number.isFinite(limit) ? limit : undefined).map((item) => (
      withContent ? item : { ...item, content: '', markdown: '' }
    ));
    res.json({ data: { root, total: items.length, items } });
  });

  // 队列状态：pending 还有多少、已归档多少
  router.get('/sync/outbox/stats', (_req, res) => {
    requireOutbound();
    quarantine();
    res.json({ data: outboxStats(defaultOutboxRoot()) });
  });

  // 批量回执：把已成功写入资料库的记录标记归档
  router.post('/sync/outbox/ack', (req, res) => {
    requireOutbound();
    quarantine();
    // 推荐形态：items: [{ id, updated_at }]，updated_at 取自 fetch 的返回。
    // 带版本戳才能拒绝"归档旧版却把新版一并标掉"的过期回执；
    // 兼容形态：ids: [...]，能用但没有这层保护，只在老脚本里出现。
    let items: Array<{ id: string; updated_at?: string }> = [];
    if (Array.isArray(req.body?.items)) {
      items = req.body.items
        .filter((it: unknown): it is { id: string; updated_at?: string } =>
          !!it && typeof it === 'object' && typeof (it as { id?: unknown }).id === 'string')
        .map((it: { id: string; updated_at?: unknown }) => ({
          id: it.id,
          updated_at: typeof it.updated_at === 'string' ? it.updated_at : undefined,
        }));
    } else if (Array.isArray(req.body?.ids)) {
      items = req.body.ids.map((id: unknown) => ({ id: String(id) }));
    }

    const outcome = ackMany(defaultOutboxRoot(), items);
    res.json({
      data: {
        ...outcome,
        count: outcome.acked.length,
         
        verified: Array.isArray(req.body?.items),
      },
    });
  });

  return router;
}

