import { materialWorkspaceRead } from '../../../shared/material-workspace-read';
import { limitedWorkspaceRole } from '../../../shared/library-policy';
import { isHomeUploadRole, isReadOnlyFileRole } from '../../../shared/file-role-policy';
import { assignedReviewPermission, canDraftOwnRevision, canRequestMaterialRelease, canReviewAssignedRelease, ownRevisionPermission, submitDraftPermission } from '../../../shared/release-submit-permission';
import { CUSTOM_FLOW_START_PERMISSION } from '../../../shared/flow-center';
import type { NextFunction, Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { AppError } from '../../core/errors';
import { AuthService, readSessionToken, type SessionUser } from './service';

export type AuthedRequest = Request & { user?: SessionUser | null; sessionToken?: string | null };

/** 解析会话，不拦截：让公开接口也能拿到当前用户 */
export function attachUser(auth: AuthService) {
  return (req: AuthedRequest, _res: Response, next: NextFunction) => {
    const token = readSessionToken(req.headers.cookie);
    req.sessionToken = token;
    req.user = auth.resolve(token);
    next();
  };
}

export function requireAuth(req: AuthedRequest, _res: Response, next: NextFunction) {
  if (!req.user) return next(AppError.unauthorized('登录已失效，请重新登录'));
  if (req.user.mustChangePassword) return next(AppError.forbidden('请先修改初始或重置密码，再访问业务功能'));
  next();
}

/** 归档自动化使用的内置身份：只有一个权限点，够读队列与写回执 */
const ARCHIVE_AGENT: SessionUser = {
  id: 0,
  username: '__archive_agent__',
  displayName: '归档自动化',
  isAdmin: false,
  mustChangePassword: false,
  roleCode: 'system',
  roleName: '系统任务',
  permissions: ['sync.archive'],
};

/** 授予归档令牌的路径白名单：写死在这里，令牌不能拿去访问别的接口 */
function normalizedPath(value: string) {
  // Express 默认忽略路由大小写和末尾斜杠；授权必须使用同样的等价路径。
  return value.toLowerCase().replace(/\/+$/, '') || '/';
}

function isOutboxRequest(req: AuthedRequest) {
  const route = normalizedPath(req.path);
  return ((req.method === 'GET' || req.method === 'HEAD') && ['/sync/outbox', '/sync/outbox/stats'].includes(route))
    || (req.method === 'POST' && route === '/sync/outbox/ack');
}

/**
 * 归档令牌旁路：请求头 `x-outbox-token` 命中配置值时，
 * 仅对出站队列三个接口注入系统身份，其余接口一律不受影响。
 *
 * 为什么不用账号密码：定时任务把管理员密码写进脚本，是要么泄漏要么过期；
 * 一个只覆盖三个接口的随机串，泄露面小得多，也便于单独撤销（改环境变量重启）。
 */
export function allowOutboxToken(token: string) {
  const expected = Buffer.from(token || '');
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (!expected.length) return next();
    if (!isOutboxRequest(req)) return next();
    const given = req.get('x-outbox-token') ?? '';
    if (!given) return next();

    const actual = Buffer.from(given);
    const same = actual.length === expected.length && timingSafeEqual(actual, expected);
    if (!same) {
      // 带着错误令牌来，直接拒绝，不要退化成"当作没登录"——那样报错更难懂
      res.setHeader('WWW-Authenticate', 'x-outbox-token');
      return next(AppError.unauthorized('归档令牌不正确'));
    }
    req.user = ARCHIVE_AGENT;
    next();
  };
}

export function requirePermission(code: string) {
  return (req: AuthedRequest, _res: Response, next: NextFunction) => {
    const user = req.user;
    if (!user) return next(AppError.unauthorized());
    if (user.isAdmin || user.permissions.includes(code)) return next();
    next(AppError.forbidden(`该操作需要权限：${code}`));
  };
}

type AccessRule = { method: string; path: string; permission: string | null; pattern: RegExp };
const ACCESS_RULES: AccessRule[] = [];
function routes(method: string, permission: string | null, ...paths: string[]) {
  for (const route of paths) {
    const pattern = route.split('/').map((part) => part.startsWith(':') ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
    ACCESS_RULES.push({ method, path: route, permission, pattern: new RegExp(`^${pattern}$`) });
  }
}

// 每个实际业务路由显式登记。null 仅用于本人偏好/剪贴板；对象归属仍由服务层校验。
routes('GET', 'account.manage', '/users', '/roles', '/permissions');
routes('POST', 'account.manage', '/users');
routes('PATCH', 'account.manage', '/users/:id');
routes('POST', 'account.manage', '/roles');
routes('DELETE', 'account.manage', '/roles/:id');
routes('PUT', 'account.manage', '/roles/:id/permissions');
routes('GET', 'material.view', '/categories', '/materials', '/materials/options', '/materials/import-template', '/materials/:id', '/materials/:id/where-used', '/materials/:id/impact', '/materials/:id/used-in', '/material-revisions/:id/maturity');
routes('POST', null, '/feedback', '/feedback/context');
routes('GET', null, '/feedback/mine');
routes('PATCH', 'audit.view', '/admin/feedback/:id');
routes('GET', 'audit.view', '/admin/feedback', '/admin/feedback/:id/image');
routes('GET', 'material.approve', '/md/v2/materials/:id/maturity-application');
routes('POST', 'material.approve', '/md/v2/materials/:id/maturity-applications');
// step6：T2→T3 只确认（不建码、不换绑；服务层再判本版是否持有当前正式码）
routes('POST', 'material.approve', '/md/v2/materials/:id/maturity-confirm-t3');
// R5：SQE 待办/决策按 material.view 过路由层，服务层严格判 SQE 角色；
// 其他类别生产码按 erp.confirm 过路由层，服务层排除 isAdmin 代办。
routes('GET', 'material.view', '/md/v2/maturity-tasks');
// R6：SQE 决策按权限点（maturity.sqe）登记，角色/用户名可变。
routes('POST', 'maturity.sqe', '/md/v2/maturity-applications/:id/sqe-decision');
routes('POST', 'erp.confirm', '/md/v2/maturity-applications/:id/material-production-code');
// step7：整机子件任务（NPI 从父申请领取；服务层再判任务状态与在途互斥）
routes('GET', 'material.approve', '/md/v2/maturity-child-tasks');
routes('POST', 'material.approve', '/md/v2/maturity-child-tasks/:taskId/open');
routes('GET', 'material.edit', '/user-options');
routes('GET', 'audit.view', '/materials/:id/audit', '/admin/download-audit', '/admin/download-audit/:id/members');
routes('POST', 'material.create', '/materials', '/materials/import/preview', '/materials/import/commit', '/materials/:id/submit');
routes('PATCH', 'material.edit', '/materials/:id');
routes('POST', 'material.edit', '/materials/:id/transfer');
routes('POST', 'material.publish', '/materials/:id/publish');
routes('POST', 'material.revise', '/materials/:id/revise');
routes('POST', 'material.obsolete', '/materials/:id/obsolete');
routes('POST', 'material.approve', '/material-revisions/:id/maturity');
routes('POST', 'category.manage', '/categories');
routes('PATCH', 'category.manage', '/categories/:id');
routes('GET', 'erp.view', '/erp-queue');
routes('GET', 'erp.confirm', '/md/v2/maturity-erp-checks', '/md/v2/maturity-erp-checks/:applicationId');
routes('POST', 'erp.confirm', '/md/v2/maturity-erp-checks/:applicationId');
// MATURITY-01 第三段：§9 换绑前核查与处置
// 读用 material.view 过中间件，服务层再判 erp.confirm 或 material.approve；
// 写核查登记用 erp.confirm（isAdmin 由服务层严格按角色拦），处置用 material.approve。
routes('GET', 'material.view', '/md/v2/maturity-switch-checks/:applicationId');
routes('POST', 'erp.confirm', '/md/v2/maturity-switch-checks/:applicationId');
routes('GET', 'material.approve', '/md/v2/switch-disposition-queue');
routes('POST', 'material.approve', '/md/v2/switch-checks/:checkId/dispositions');
// MATURITY-01 第四段：生产执行版切换（服务层再按 erp.confirm 角色严格判）
routes('GET', 'erp.confirm', '/md/v2/switch-execution-queue', '/md/v2/switch-executions/:applicationId');
routes('POST', 'erp.confirm', '/md/v2/switch-executions/:applicationId');
// step4/fix1：生产执行版指针一致性（扫描只读；修正逐物料、仅隔离演练环境，服务层再闸门）
routes('GET', 'erp.confirm', '/md/v2/pointer-consistency', '/md/v2/pointer-consistency/:materialId');
routes('POST', 'erp.confirm', '/md/v2/pointer-consistency/:materialId/repair');
// step5：普通 3 类首次取得 1 码（服务层再闸演练环境与防重复建号）
routes('GET', 'erp.confirm', '/md/v2/first-code/:applicationId');
routes('POST', 'erp.confirm', '/md/v2/first-code/:applicationId');
// 第八段：父 BOM 同步待办（读/写都只给角色 erp.confirm；路由层再严格判角色）
routes('GET', 'erp.confirm', '/md/v2/parent-bom-tasks');
routes('POST', 'erp.confirm', '/md/v2/parent-bom-tasks/:taskId/sync');
routes('PATCH', 'erp.confirm', '/erp-queue/:id');

routes('GET', 'bom.view', '/products', '/batches', '/bom-versions', '/bom-versions/:id', '/material-revisions/:id/bom');
routes('GET', 'bom.compare', '/bom-versions/:id/compare', '/material-revisions/:id/bom/compare');
routes('GET', 'bom.export', '/bom-versions/:id/package', '/material-revisions/:id/bom/export');
 
 
// 因此预览/导出/原文件重下改为登录即可、由服务层按“实际引用可读”整份判；
// 保存方案（plans）仍是 PLM 写记录，继续要求 bom.export。
routes('POST', null,
  '/md/v2/materials/:id/versions/:revisionId/erp-list/preview',
  '/md/v2/materials/:id/versions/:revisionId/erp-list/export');
routes('POST', 'bom.export',
  '/md/v2/materials/:id/versions/:revisionId/erp-list/plans');
 
routes('GET', 'bom.export',
  '/md/v2/materials/:id/versions/:revisionId/erp-list/plans',
  '/md/v2/materials/:id/versions/:revisionId/erp-list/plans/:planId');
routes('GET', null,
  '/md/v2/materials/:id/versions/:revisionId/purchase-bundle',
  '/md/v2/materials/:id/versions/:revisionId/purchase-deliveries',
  '/md/v2/materials/:id/versions/:revisionId/impact',
  '/md/v2/materials/:id/versions/:revisionId/erp-list/exports',
  '/md/v2/materials/:id/versions/:revisionId/erp-list/exports/:exportId/download');
routes('POST', 'bom.edit', '/products', '/products/:id/batches', '/bom-versions', '/bom-versions/:id/lines', '/material-revisions/:id/bom-lines', '/material-revisions/:id/bom-lines/refresh-outdated');
routes('PATCH', 'bom.edit', '/batches/:id', '/bom-versions/:id', '/bom-lines/:id', '/material-bom-lines/:id');
routes('DELETE', 'bom.edit', '/bom-lines/:id', '/material-bom-lines/:id');
routes('POST', 'bom.publish', '/bom-versions/:id/transition');

routes('GET', 'document.view', '/document-folders', '/documents', '/documents/:id/download', '/documents/:id/versions',
  '/documents/:id/preview', '/documents/:id/preview/raw', '/documents/:id/preview/pdf-pages', '/documents/:id/preview/pdf-pages/:page');
// 新建目录/新文档仍要求全局上传权。已有普通文档升下一版不是“新建另一份文档”：
// 它由 DocumentService 在同一写事务内按来源位置、对象/目录编辑权、项目可见性和
// 生命周期重新校验。把该路由留为仅登录，避免全局 document.upload 遮住合法的
// 对象维护授权；普通 POST /documents 仍不会因此放开。
routes('POST', 'document.upload', '/document-folders', '/documents');
routes('POST', null, '/documents/:id/versions');
routes('PATCH', null, '/documents/:id');
// 目录改名/移动/删除：判定在 WorkspaceCurator 内（folder.edit / folder.delete / 系统目录保护），
// URL 模式表达不了"这一层这个目录"的权限；原先要求全局 document.edit/delete，
 
routes('PATCH', null, '/document-folders/:id', '/documents/:id/location');
routes('DELETE', null, '/document-folders/:id');
routes('POST', 'document.edit', '/documents/:id/transition');
routes('GET', 'material.view', '/switches', '/releases', '/dashboard');
routes('POST', 'material.revise', '/switches');
routes('POST', 'material.approve', '/switches/:id/transition', '/ecns/:id/transition', '/deviations/:id/disposition');
routes('POST', 'material.publish', '/releases', '/releases/:id/send', '/releases/:id/confirm', '/releases/:id/void');
routes('GET', 'audit.view', '/ecns', '/deviations', '/checks/friday');
routes('POST', 'material.edit', '/ecns', '/deviations');
routes('GET', 'system.view', '/system/data-info');
routes('GET', 'system.backup', '/backup');
routes('POST', 'system.backup', '/system/backup', '/system/backups/check');

routes('GET', 'material.view', '/md/ownership/materials/:id/folder', '/md/materials', '/md/materials/:id', '/md/materials/:id/impact', '/md/materials/:id/usage', '/md/materials/:id/versions', '/md/materials/:id/usage/flat', '/md/materials/:id/can-paste', '/md/search', '/md/dicts', '/md/dicts/:code/items', '/md/categories/tree', '/md/categories/children', '/md/categories/:id/expand-all', '/md/reqs', '/md/reqs/:id', '/md/reqs/:id/lines', '/md/reqs/:id/receipt-status');
 
// 条目级"是不是本人草稿 / 是不是当前审批人"在服务层判定，这里只做动作级粗闸。
routes('GET', 'material.view', '/mr/candidates', '/mr/precheck', '/mr/requests', '/mr/requests/:id', '/mr/todos');
routes('POST', submitDraftPermission, '/mr/requests', '/mr/items/:id/resubmit');
// 09 联合申请：预览与提交都要发起权；服务层再判维护人/依赖/预览摘要
routes('POST', submitDraftPermission, '/mr/joint/preview', '/mr/joint/requests');
// 历史送审件取件：读取权限（申请人/本条审批人/管理员）在服务层判定
routes('GET', 'material.view', '/mr/items/:itemId/submissions/:seq/files/:index/download');
routes('POST', assignedReviewPermission, '/mr/items/:id/return');
 
routes('POST', assignedReviewPermission, '/mr/items/:id/approve');
 
routes('GET', 'erp.view', '/erp/queue', '/erp/categories', '/erp/batches', '/erp/batches/:id', '/erp/batches/:id/download', '/erp/receipt-audit', '/erp/risk-report');
routes('POST', 'material.export', '/erp/batches');
routes('PATCH', 'material.export', '/erp/batches/:id/items/:itemId/category');
routes('POST', 'material.export', '/erp/batches/:id/export');
 
routes('POST', 'erp.confirm', '/erp/batches/:id/receipt/preview', '/erp/batches/:id/receipt', '/erp/batches/:id/receipt-list/preview', '/erp/batches/:id/receipt-list');
 
routes('GET', 'erp.confirm', '/mr/publish-queue');
routes('POST', 'erp.confirm', '/mr/items/:id/publish');
routes('GET', 'erp.confirm', '/mr/erp-recheck-queue');
routes('GET', 'erp.confirm', '/mr/erp-recheck-history');
routes('POST', 'erp.confirm', '/mr/items/:id/erp-recheck');
routes('GET', 'erp.confirm', '/mr/legacy-first-queue');
routes('POST', 'erp.confirm', '/mr/items/:id/legacy-first-publish');
routes('POST', 'erp.confirm', '/mr/items/:id/erp-return');
routes('POST', 'erp.confirm', '/mr/items/:id/erp-complete');
 
routes('GET', 'material.approve', '/mr/revision-queue');
routes('POST', 'material.approve', '/mr/items/:id/publish-revision');
routes('PATCH', 'material.export', '/erp/batches/:id/items/:itemId/asset');
// 基础表三项开关（AC/AD/AE）：办理人在首次导出前调整；与组织表十个开关无关
routes('PATCH', 'material.export', '/erp/batches/:id/base-switches');
routes('POST', 'material.export', '/erp/batches/:id/org/export');
routes('GET', 'erp.view', '/erp/batches/:id/org/download');
routes('POST', 'material.create', '/md/materials', '/md/materials/:id/submit', '/md/materials/:id/save-as', '/md/reqs');
routes('GET', 'material.create', '/md/materials/import-template');
// B2：只读预览（独立端点，默认由模块开关关闭；登记为建料权限，未登录/只读账号不得到预览结果）
routes('GET', 'material.create', '/md/material-previews/options');
routes('POST', 'material.create', '/md/material-previews');
routes('POST', 'material.create', '/md/materials/import/preview', '/md/materials/import/commit');
 
routes('GET', 'material.create', '/md/ownership/folders');
// B3C2：新模型（stable_v1）独立路由。读走 material.view，写走 material.create/edit。
// 这些 GET 在物料库/物料抽屉中使用。只开放这些读操作，保持流程及其他入口原有授权。
const workspaceReadPaths = new Set([
  '/md/v2/ping', '/md/v2/options', '/md/v2/materials', '/md/v2/materials/:id',
  '/md/v2/materials/:id/versions', '/md/v2/materials/:id/maintainer',
  '/md/v2/materials/:id/versions/:revisionId/children', '/md/v2/materials/:id/versions/:revisionId/parents',
  '/md/v2/materials/:id/versions/:revisionId/erp-identity', '/md/v2/materials/:id/versions/:revisionId/erp-identity/change',
  '/md/v2/materials/:id/versions/:revisionId/bom', '/md/v2/materials/:id/versions/:revisionId/bom-check',
  '/md/v2/materials/:id/versions/:revisionId/bom-carry', '/md/v2/materials/:id/versions/:revisionId/field-changes',
  // 原件仍由 fileForDownload 逐次核对岗位、资料用途、物料及具体版本。
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId/download',
]);
routes('GET', 'material.view', ...workspaceReadPaths);
// 轻量预览: 登录即可到达动作入口，是否可读/可取原件由资料区服务端权限逐次判定。
routes('GET', null,
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview-access',
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview',
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/pdf-pages',
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/pdf-pages/:page',
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/step-shape/:view',
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/raw',
  '/md/v2/preview/readers');
routes('POST', null, '/md/v2/materials/:id/versions/:revisionId/folders', '/md/v2/materials/:id/versions/:revisionId/files');
 
// 这里只要求登录，与上面的单条整理接口同一口径。
routes('POST', null, '/md/v2/materials/:id/versions/:revisionId/transfer');
routes('POST', null, '/md/v2/materials/:id/versions/:revisionId/folders/:folderId/rename',
  '/md/v2/materials/:id/versions/:revisionId/folders/:folderId/move',
  '/md/v2/materials/:id/versions/:revisionId/folders/:folderId/copy',
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId/rename',
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId/move',
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId/copy');
routes('DELETE', null, '/md/v2/materials/:id/versions/:revisionId/folders/:folderId',
  '/md/v2/materials/:id/versions/:revisionId/files/:fileId');
routes('POST', 'material.create', '/md/v2/materials', '/md/v2/materials/batch');
// UX-P1：请求状态核对是只读查询，读权限即可
routes('POST', 'material.view', '/md/v2/materials/request-status');
routes('POST', 'material.edit', '/md/v2/materials/:id/rename');
 
 
routes('POST', ownRevisionPermission, '/md/v2/materials/:id/revisions/draft');
 
routes('GET', 'material.view', '/md/v2/materials/:id/versions/:revisionId/bom-candidates');
routes('GET', 'material.view', '/md/v2/materials/:id/versions/:revisionId/bom-lines/:lineId/options');
routes('PATCH', 'material.edit', '/md/v2/materials/:id/versions/:revisionId/bom-lines/:lineId');
routes('DELETE', 'material.edit', '/md/v2/materials/:id/versions/:revisionId/bom-lines/:lineId');
routes('POST', 'material.edit', '/md/v2/materials/:id/versions/:revisionId/bom-lines/:lineId/switch');
routes('POST', 'material.edit', '/md/v2/materials/:id/versions/:revisionId/bom-lines',
  '/md/v2/materials/:id/versions/:revisionId/bom-lines/resolve',
  '/md/v2/materials/:id/versions/:revisionId/bom-lines/batch');
routes('PATCH', 'material.edit', '/md/v2/materials/:id/versions/:revisionId');
routes('POST', 'material.edit', '/md/v2/materials/:id/versions/:revisionId/bom-decisions');
 
 
routes('GET', 'material.approve', '/md/v2/materials/:id/maintainer/recipients');
routes('POST', 'material.approve', '/md/v2/materials/:id/maintainer');
routes('PATCH', 'material.edit', '/md/materials/:id', '/md/materials/:id/inline');
routes('POST', 'material.edit', '/md/materials/bulk-update', '/md/materials/bulk-move', '/md/materials/:id/drag-move', '/md/materials/:id/change', '/md/merge/mark-golden');
routes('POST', 'material.publish', '/md/materials/:id/publish');
routes('POST', 'material.revise', '/md/materials/:id/revise');
routes('POST', 'material.obsolete', '/md/materials/:id/disable', '/md/materials/:id/enable', '/md/materials/:id/scrap');
routes('POST', 'material.approve', '/md/reqs/:id/review', '/md/material-changes/:id/execute');
routes('POST', 'material.export', '/md/reqs/:id/export');
routes('GET', 'material.export', '/md/reqs/:id/export-excel');
// 组织公共信息表（23 列）：与基础表同属「导出」，复用同一个权限码，不另造一个
routes('GET', 'material.export', '/md/reqs/:id/export-org-preview', '/md/reqs/:id/export-org-excel');
// 基础表导出体检：与基础表下载同属「导出」。只读，但会暴露分类缺口与物料名，
// 所以照样要权限，不能因为"只是预览"就放开。
routes('GET', 'material.export', '/md/reqs/:id/export-base-preview');
routes('POST', 'erp.confirm', '/md/materials/:id/receive-code', '/md/req-lines/:id/receive-code',
  '/md/req-lines/:id/receipt', '/md/req-lines/:id/materialize', '/md/reqs/:id/receipts');
routes('PATCH', 'erp.confirm', '/md/reqs/:id/lines/:lineId/folder');
routes('POST', 'erp.confirm', '/md/reqs/:id/receipt-file/preview', '/md/reqs/:id/receipt-file/commit');
routes('POST', 'erp.view', '/md/reconcile');
routes('GET', 'audit.view', '/md/material-changes/:id', '/md/materials/:id/changes', '/md/audit', '/md/audit/:entityType/:entityId', '/md/merge/candidates', '/md/quality/metrics');
routes('POST', 'category.manage', '/md/categories', '/md/categories/import', '/md/categories/:id/move');
routes('PATCH', 'category.manage', '/md/categories/:id');
routes('DELETE', 'category.manage', '/md/categories/:id');

routes('GET', 'bom.view', '/md/boms', '/md/boms/:id', '/md/boms/:id/lines', '/md/boms/:id/validate', '/md/boms/:id/packages', '/md/boms/:id/expand-suite', '/md/bom-changes/:id', '/md/boms/:id/changes');
routes('GET', 'bom.export', '/md/boms/:id/export-excel');
routes('POST', 'bom.view', '/md/boms/:id/check-suite');
routes('POST', 'bom.edit', '/md/boms', '/md/boms/:id/lines', '/md/boms/:id/package', '/md/boms/:id/replace-package', '/md/boms/:id/convert-mbom', '/md/boms/:id/add-auxiliary', '/md/boms/:id/change', '/md/boms/:id/paste-references');
routes('PATCH', 'bom.edit', '/md/boms/:id/lines/:lineId');
routes('DELETE', 'bom.edit', '/md/boms/:id/lines/:lineId');
routes('POST', 'bom.publish', '/md/boms/:id/publish', '/md/bom-changes/:id/execute');

routes('GET', null, '/md/clipboard', '/md/view-configs/:viewKey', '/md/view-configs/:viewKey/default', '/md/layout/:layoutKey');
routes('POST', null, '/md/clipboard/copy', '/md/clipboard/cut', '/md/clipboard/clear', '/md/clipboard/remove', '/md/view-configs/:viewKey', '/md/layout/:layoutKey');
routes('DELETE', null, '/md/view-configs/:id');
routes('GET', 'sync.archive', '/sync/outbox', '/sync/outbox/stats');
routes('POST', 'sync.archive', '/sync/outbox/ack');

 
//
// 这里**刻意登记为 null（仅要求登录）**，因为目录/对象级权限无法用 URL 模式表达：
// "这个人对这个目录有没有 folder.grant" 取决于目录树、项目绑定、成员资格与授权行，
// 是运行期数据而不是路径。放个动作级码上去只会得到两种坏结果——
// 要么码太宽（登录即可），要么码太窄（合法用户被误拒）。
//
// 真正的判定在 WorkspaceService 事务内完成：actor 来自会话、委派范围、可授能力、
// 目标作用域、ACL 纪元逐项校验，任一项不过即拒绝。**路由登记通过 ≠ 业务通过**。
routes('GET', null, '/ws/projects');
routes('POST', null, '/ws/projects');
 
// 登记为 null（仅要求登录），判定在 WorkspaceReader 内逐条完成。
routes('GET', null, '/ws/folders', '/ws/folders/search');
routes('GET', null, '/ws/folders/:folderId/refs');
 
routes('POST', null, '/ws/folders/:folderId/refs');
 
routes('POST', 'material.create', '/ws/folders/:folderId/materials');
routes('GET', null, '/ws/folders/:folderId/material-candidates');
routes('POST', null, '/ws/folders/:folderId/material-refs');
routes('GET', null, '/ws/folders/:folderId/refs/:refId/removal-preview');
routes('DELETE', null, '/ws/folders/:folderId/refs/:refId');
// 文件本体回收记录：动作级权限（document.delete）在服务端判，这里只要求登录
routes('GET', null, '/ws/recycles/:id');
routes('POST', null, '/ws/recycles/:id/retry');
routes('POST', null, '/ws/folders/:folderId/refs/:refId/move');
routes('POST', null, '/ws/folders/:folderId/managed-anchor-repair');
routes('POST', null, '/ws/batch');
routes('POST', null, '/ws/projects/:projectId/initialize');
routes('GET', null, '/ws/projects/:projectId/members');
routes('PUT', null, '/ws/projects/:projectId/members');
routes('DELETE', null, '/ws/projects/:projectId/members/:userId');
routes('PUT', null, '/ws/folders/:folderId/binding');
routes('GET', null, '/ws/folders/:folderId/grant-candidates');
routes('GET', null, '/ws/folders/:folderId/grants');
routes('PUT', null, '/ws/folders/:folderId/grants');
routes('DELETE', null, '/ws/folders/:folderId/grants/:userId');
routes('GET', null, '/ws/objects/:type/:objectId/grants');
routes('PUT', null, '/ws/objects/:type/:objectId/grants');
routes('DELETE', null, '/ws/objects/:type/:objectId/grants/:userId');

// 具体路由优先于同长度的 :id 模式，与 Express 的静态路由注册顺序一致。
routes('GET', null, '/mr/items/:id/applicant-progress');
routes('GET', null, '/flow-center/catalog', '/flow-center/instances');
routes('POST', CUSTOM_FLOW_START_PERMISSION, '/flow-center/instances');
routes('POST', null, '/flow-center/instances/:id/decision', '/flow-center/templates');
routes('PUT', null, '/flow-center/templates/:id');
ACCESS_RULES.sort((a, b) => (a.path.match(/:/g)?.length ?? 0) - (b.path.match(/:/g)?.length ?? 0));

export function accessRuleFor(method: string, route: string): AccessRule | undefined {
  const effectiveMethod = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  return ACCESS_RULES.find((rule) => rule.method === effectiveMethod && rule.pattern.test(normalizedPath(route)));
}

/** 兼容原挂载名；现在覆盖读写和导出。未登记端点即使管理员也拒绝，避免新增接口失守。 */
export function guardWrites(req: AuthedRequest, _res: Response, next: NextFunction) {
  const user = req.user;
  if (!user) return next(AppError.unauthorized());
  const rule = accessRuleFor(req.method, req.path);
  if (!rule) return next(AppError.forbidden('该接口尚未配置访问权限'));
  // 个人空间建普通目录只看本人所有权，WorkspaceWriter 在事务中核对父目录。
   
  if (rule.method === 'POST' && (rule.path === '/document-folders' || rule.path === '/documents')) {
    const scope = req.query?.scope;
    if (isReadOnlyFileRole(user.roleCode, user.homeAudience)) return next(AppError.forbidden('只读岗位不能新建目录或上传文件'));
    if (scope === 'home' && (rule.path === '/document-folders' || isHomeUploadRole(user.roleCode, user.homeAudience))) return next();
    if (scope !== 'home') {
      if (limitedWorkspaceRole(user.roleCode)) return next(AppError.forbidden('该岗位使用 Home 和物料库'));
      if (isHomeUploadRole(user.roleCode,user.homeAudience) || user.permissions.includes('library.organize')) return next();
    }
  }
  if (rule.method === 'GET' && workspaceReadPaths.has(rule.path) && user.permissions.includes(materialWorkspaceRead)) return next();
  if (rule.permission === ownRevisionPermission && canDraftOwnRevision(user)) return next();
  if (rule.permission === assignedReviewPermission && canReviewAssignedRelease(user)) return next();
  if (rule.permission === submitDraftPermission && canRequestMaterialRelease(user)) return next();
  if (rule.permission === null || user.isAdmin || user.permissions.includes(rule.permission)) return next();
  next(AppError.forbidden(`该操作需要权限：${rule.permission}`));
}
