import { trackTransfer } from '../download-audit';
import { canRequestMaterialRelease, canReviewAssignedRelease } from '../../../shared/release-submit-permission';
import { Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../../core/config';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import type { AuthedRequest } from '../auth/middleware';
import { ensureMaterialReleaseSchema } from './schema';
import {
  applicantProgress, approveItem, candidatesByCodes, countAwaiting, erpCompleteRevision, listAwaiting, listCandidates, listErpRecheckHistory,
  listErpRecheckQueue, listLegacyFirstQueue, listMine, listPublishQueue, listRevisionPublishQueue, precheck,
  publishItem, publishLegacyFirst, publishRevision,
  recordErpRecheck, requestDetail, resubmit, returnFromErpRecheck, returnItem, submissionFileForDownload, submit, type Actor,
} from './service';
import { previewJoint, submitJoint } from './joint';

const submitInput = z.object({
  materialIds: z.array(z.coerce.number().int().positive()).min(1).max(50),
  note: z.string().trim().max(500).nullish(),
}).strict();

const jointPreviewInput = z.object({
  materialId: z.coerce.number().int().positive(),
  revisionId: z.coerce.number().int().positive(),
  selectedRevisionIds: z.array(z.coerce.number().int().positive()).max(200).optional(),
}).strict();
const jointSubmitInput = z.object({
  materialId: z.coerce.number().int().positive(),
  revisionId: z.coerce.number().int().positive(),
  selectedRevisionIds: z.array(z.coerce.number().int().positive()).max(200),
  previewDigest: z.string().trim().min(32).max(128),
  note: z.string().trim().max(500).nullish(),
}).strict();

const commentInput = z.object({ comment: z.string().trim().min(2).max(500) }).strict();
const resubmitInput = z.object({ comment: z.string().trim().max(500).nullish() }).strict();
/**
 * 审批意见是**可选项**（fix2 / T O6）。
 *
 * 界面把意见标为"可选"，留空时发 `{comment: null}`；原来的 `commentInput.partial()`
 * 只接受缺省 undefined，null 直接被 zod 拒成 400，点「确认同意」看起来没反应。
 * 这里显式归一：null / undefined / 纯空白都视为"没写意见"；真写了但不足 2 字仍拒绝，
 * 避免把空白或单字当成意见写进历史。首发与升版共用本路由，口径一致。
 */
const approveInput = z.object({
  comment: z.preprocess(
    (value) => (value === null || value === undefined
      ? undefined
      : (typeof value === 'string' && value.trim() === '' ? undefined : value)),
    z.string().trim().min(2).max(500).optional(),
  ),
}).strict();
const recheckInput = z.object({
  result: z.literal('confirmed'),
  basis: z.string().trim().min(2).max(500),
}).strict();

/** 动作级权限：路由登记之外再判一次，避免中间件表被误改就整条失守 */
function requirePermission(actor: Actor & { permissions: string[] }, code: string, label: string): void {
  if (actor.isAdmin) return;
  if (!actor.permissions.includes(code)) throw AppError.forbidden(`需要权限：${label}（${code}）`);
}

function hasErpConfirmRole(db: Db, userId: number): boolean {
  const row = db.prepare(`
    SELECT 1 FROM users u
      JOIN role_permissions rp ON rp.roleId = u.roleId
      JOIN permissions p ON p.id = rp.permissionId AND p.code = 'erp.confirm'
     WHERE u.id = ? AND u.status = '启用'
  `).get(userId);
  return Boolean(row);
}

/**
 * 条目级 ERP 最终确认权：**不因 isAdmin 放行**。
 *
 * fix1 的要求是"物料管理员核原码并逐颗确认完成"，不是把 `material.approve` 发给管理员。
 * 试用管理员（trial-admin）虽是 isAdmin，但**角色**没有 `erp.confirm`，不应代点最后一步。
 * 因此这里查 `role_permissions`，不看 `user.permissions`（isAdmin 会把有效权限补成全部）。
 */
function requireErpConfirm(db: Db, actor: Actor & { permissions: string[] }): void {
  if (!hasErpConfirmRole(db, actor.userId)) {
    throw AppError.forbidden('需要权限：核对已有 ERP 码（erp.confirm）');
  }
}

function actorOf(req: unknown): Actor & { permissions: string[] } {
  const user = (req as AuthedRequest).user;
  if (!user) throw AppError.unauthorized();
  return { userId: user.id, username: user.username, isAdmin: Boolean(user.isAdmin), permissions: user.permissions ?? [] };
}

function idOf(raw: unknown, label: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw AppError.badRequest(`${label} 不合法`);
  return value;
}

 
export function materialReleaseRoutes(db: Db, config: AppConfig) {
  ensureMaterialReleaseSchema(db);
  const router = Router();
  /** 附件位置与下载同源：预检"能不能下载"必须读同一批目录，否则会出现预检放行、下载 404 */
  const storage = { uploadDir: config.uploadDir, legacyUploadDir: config.legacyUploadDir };

  /**
   * 候选列表。
   *
   * - 不带 `codes`：本人（当前维护人）名下仍是草稿的物料，供弹窗列表；
   * - 带 `codes`：按手填的永久 PLM 编号解析（08）。解析不到或认不出的编号原样回报，
   *   由界面点名，不按相似名或前缀猜；判定仍走同一套 precheck。
   */
  router.get('/mr/items/:id/applicant-progress', (req,res)=>{
    res.json({data:applicantProgress(db,actorOf(req),idOf(req.params.id,'条目 id'))});
  });
  router.get('/mr/candidates', (req, res) => {
    const actor = actorOf(req);
    const codes = String(req.query.codes ?? '').trim();
    if (codes) {
      res.json({ data: candidatesByCodes(db, actor, storage, codes) });
      return;
    }
    res.json({ data: { items: listCandidates(db, actor, storage), unresolved: [], invalid: [], versionHints: [] } });
  });

  router.get('/mr/precheck', (req, res) => {
    const actor = actorOf(req);
    const raw = String(req.query.materialIds ?? '');
    const ids = raw.split(',').map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value > 0);
    if (!ids.length) throw AppError.badRequest('请提供 materialIds');
    res.json({ data: { items: precheck(db, actor, ids, storage) } });
  });

  router.post('/mr/requests', (req, res) => {
    const actor = actorOf(req);
    if (!canRequestMaterialRelease(actor)) throw AppError.forbidden('当前账号没有提交本人草稿的权限');
    const input = submitInput.parse(req.body ?? {});
    res.status(201).json({ data: submit(db, actor, input.materialIds, storage, input.note ?? null) });
  });

  /**
   * 09 联合申请：预览/重算。
   *
   * 只读，不写任何表；界面每勾选一次就重算，返回多级结构、可加入原因与预览摘要。
   * 摘要覆盖：父件版本、每个节点的版本/状态/内容指纹、每条边的数量位号路径、当前选择集合。
   */
  router.post('/mr/joint/preview', (req, res) => {
    const actor = actorOf(req);
    if (!canRequestMaterialRelease(actor)) throw AppError.forbidden('当前账号没有提交本人草稿的权限');
    const input = jointPreviewInput.parse(req.body ?? {});
    res.json({ data: previewJoint(db, actor, storage, input) });
  });

  /** 09 联合申请：一次提交父件与所选草稿子件；摘要不符/任一不合法整批零写入。 */
  router.post('/mr/joint/requests', (req, res) => {
    const actor = actorOf(req);
    if (!canRequestMaterialRelease(actor)) throw AppError.forbidden('当前账号没有提交本人草稿的权限');
    const input = jointSubmitInput.parse(req.body ?? {});
    res.status(201).json({ data: submitJoint(db, actor, storage, input) });
  });

  router.get('/mr/requests', (req, res) => {
    const actor = actorOf(req);
    res.json({ data: { requests: listMine(db, actor) } });
  });

  router.get('/mr/requests/:id', (req, res) => {
    const actor = actorOf(req);
    res.json({ data: requestDetail(db, actor, idOf(req.params.id, '申请 id')) });
  });

  router.get('/mr/todos', (req, res) => {
    const actor = actorOf(req);
    const canApprove = canReviewAssignedRelease(actor);
    const canFinishRevision = Boolean(actor.isAdmin) || actor.permissions.includes('material.approve');
    /**
     * 发布待办只给**确认 ERP 审核完成**的人（物料管理员，`erp.confirm`）。
     * 工程师有发起权、没有确认权：他自己的草稿不会出现在这里。
     */
    const canConfirm = Boolean(actor.isAdmin) || actor.permissions.includes('erp.confirm');
    /**
     * fix1：核原码与"逐颗确认完成"是**物料管理员**的条目级动作，不因 isAdmin 放行。
     * 试用管理员（NPI）没有 erp.confirm，不应看到核原码待办或代点最后一步。
     */
    const canRecheck = hasErpConfirmRole(db, actor.userId);
    res.json({
      data: {
        canApprove,
        canConfirm,
        // 只算"登记我为当前节点办理人"的条目：有审批权不等于能处理别人的节点
        awaitingCount: canApprove ? countAwaiting(db, actor) : 0,
        awaiting: canApprove ? listAwaiting(db, actor) : [],
        publishQueue: canConfirm ? listPublishQueue(db) : null,
         
        canRecheck,
        recheckQueue: canRecheck ? listErpRecheckQueue(db, actor) : null,
        recheckHistory: canRecheck ? listErpRecheckHistory(db) : null,
        // 已导入原码的首次发布：与升版核原码分开显示，不进入普通 ERP 发号队列
        legacyFirstQueue: canRecheck ? listLegacyFirstQueue(db, actor) : null,
         
        revisionQueue: canFinishRevision ? listRevisionPublishQueue(db) : null,
        mine: listMine(db, actor),
      },
    });
  });

  /** 升版核原码待办（物料管理员）：已审通过、版本冻结、且实际改变 ERP 输出的条目 */
  router.get('/mr/erp-recheck-queue', (req, res) => {
    const actor = actorOf(req);
    requireErpConfirm(db, actor);
    res.json({ data: listErpRecheckQueue(db, actor) });
  });

  /** 核原码历史：含已发布与已作废（退回作废的依据保留） */
  router.get('/mr/erp-recheck-history', (req, res) => {
    const actor = actorOf(req);
    requireErpConfirm(db, actor);
    res.json({ data: listErpRecheckHistory(db) });
  });

  /** 存量原码首发：只列已审、冻结、有 legacy 身份的首次发布条目。 */
  router.get('/mr/legacy-first-queue', (req, res) => {
    const actor = actorOf(req);
    requireErpConfirm(db, actor);
    res.json({ data: listLegacyFirstQueue(db, actor) });
  });

   
  router.post('/mr/items/:id/legacy-first-publish', (req, res) => {
    const actor = actorOf(req);
    requireErpConfirm(db, actor);
    const input = z.object({ basis: z.string().trim().min(4).max(500) }).strict().parse(req.body ?? {});
    res.json({ data: publishLegacyFirst(db, actor, idOf(req.params.id, '条目 id'), input.basis) });
  });

   
  router.post('/mr/items/:id/erp-recheck', (req, res) => {
    const actor = actorOf(req);
    requireErpConfirm(db, actor);
    const input = recheckInput.parse(req.body ?? {});
    res.json({ data: recordErpRecheck(db, actor, idOf(req.params.id, '条目 id'), input) });
  });

  /** 核原码阶段按条退回（只影响这一颗；已有核对记录作废并留原因） */
  router.post('/mr/items/:id/erp-return', (req, res) => {
    const actor = actorOf(req);
    requireErpConfirm(db, actor);
    const input = commentInput.parse(req.body ?? {});
    res.json({ data: returnFromErpRecheck(db, actor, idOf(req.params.id, '条目 id'), input.comment) });
  });

  /**
   * 物料管理员逐颗确认完成（fix1）：核原码后由本人点这一步，发布下一个 A 号并沿用原码。
   * 权限是**条目级 ERP 最终确认权** `erp.confirm`，不授予全局 `material.approve`；
   * 没有该条目 active 核原码记录时服务端拒绝。
   */
  router.post('/mr/items/:id/erp-complete', (req, res) => {
    const actor = actorOf(req);
    requireErpConfirm(db, actor);
    res.json({ data: erpCompleteRevision(db, actor, idOf(req.params.id, '条目 id')) });
  });

  /** 升版发布待办（NPI）：已审通过、仅内部资料变化的升版条目 */
  router.get('/mr/revision-queue', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'material.approve', '审批/完成物料升版');
    res.json({ data: listRevisionPublishQueue(db) });
  });

  /** 发布待办单独可取（物料管理员刷新用；与 /mr/todos 同一份判断） */
  router.get('/mr/publish-queue', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'erp.confirm', '确认 ERP 审核完成');
    res.json({ data: listPublishQueue(db) });
  });

   
  router.post('/mr/items/:id/publish', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'erp.confirm', '确认 ERP 审核完成');
    const input = resubmitInput.parse(req.body ?? {});
    res.json({ data: publishItem(db, actor, idOf(req.params.id, '条目 id'), input.comment ?? null) });
  });

  /**
   * 按历史提交取件：`seq` 是第几次提交，`index` 是当次快照里的文件序号（研发在前、采购在后）。
   * 权限与"能不能看这条申请"同源：申请人 / 本条当前审批人 / 管理员。
   */
  router.get('/mr/items/:itemId/submissions/:seq/files/:index/download', (req, res, next) => {
    const actor = actorOf(req);
    const itemId = idOf(req.params.itemId, '条目 id');
    const seq = idOf(req.params.seq, '提交序号');
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0) throw AppError.badRequest('文件序号不合法');
    const file = submissionFileForDownload(db, actor, itemId, seq, index, storage);
    trackTransfer(req,res,{kind:'submission-file',source:'发布提交 #'+itemId+'/'+seq,name:file.name});
    res.download(file.fullPath, file.name, (error) => { if (error && !res.headersSent) next(error); });
  });

   
  router.post('/mr/items/:id/publish-revision', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'material.approve', '审批/完成物料升版');
    res.json({ data: publishRevision(db, actor, idOf(req.params.id, '条目 id')) });
  });

  router.post('/mr/items/:id/approve', (req, res) => {
    const actor = actorOf(req);
    if (!canReviewAssignedRelease(actor)) throw AppError.forbidden('当前账号没有物料发布审核权限');
    const input = approveInput.parse(req.body ?? {});
    res.json({ data: approveItem(db, actor, idOf(req.params.id, '条目 id'), input.comment ?? null) });
  });

  router.post('/mr/items/:id/return', (req, res) => {
    const actor = actorOf(req);
    if (!canReviewAssignedRelease(actor)) throw AppError.forbidden('当前账号没有物料发布审核权限');
    const input = commentInput.parse(req.body ?? {});
    res.json({ data: returnItem(db, actor, idOf(req.params.id, '条目 id'), input.comment) });
  });

  router.post('/mr/items/:id/resubmit', (req, res) => {
    const actor = actorOf(req);
    if (!canRequestMaterialRelease(actor)) throw AppError.forbidden('当前账号没有提交本人草稿的权限');
    const input = resubmitInput.parse(req.body ?? {});
    res.json({ data: resubmit(db, actor, idOf(req.params.id, '条目 id'), storage, input.comment ?? null) });
  });

  return router;
}
