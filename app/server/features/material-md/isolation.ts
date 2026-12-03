/**
 * 隔离模式闸门（B3C2-C）。
 *
 * 为什么需要：旧 legacy 写入**不参与**新模型的占用协调（不写 `md_material_occupancy`、
 * 不占 `md_plm_code_pool`）。在同一个库里同时开新旧写入，等于让两套身份与查重并行，
 * 结果无法解释。所以合成/演练库在开新写入时必须**关掉旧写入口**，并且是服务端拒绝，
 * 不是前端隐藏按钮。
 *
 * 只拦"会写物料身份/名称规格/状态/占用"的旧路由；读接口、字典、分类、BOM 等不动。
 * 返回 409 `ISOLATION_MODE`，文案直接说明这是隔离模式，避免被当成权限问题排查。
 */
import type { NextFunction, Request, Response } from 'express';

type LegacyWriteRoute = { method: string; pattern: RegExp; label: string };

const LEGACY_WRITE_ROUTES: LegacyWriteRoute[] = [
  { method: 'POST', pattern: /^\/md\/materials$/, label: '旧单建' },
  { method: 'PATCH', pattern: /^\/md\/materials\/[^/]+$/, label: '旧整行编辑' },
  { method: 'PATCH', pattern: /^\/md\/materials\/[^/]+\/inline$/, label: '旧行内编辑' },
  { method: 'POST', pattern: /^\/md\/materials\/bulk-update$/, label: '旧批量改' },
  { method: 'POST', pattern: /^\/md\/materials\/bulk-move$/, label: '旧批量移动' },
  { method: 'POST', pattern: /^\/md\/materials\/[^/]+\/drag-move$/, label: '旧拖拽移动' },
  { method: 'POST', pattern: /^\/md\/materials\/[^/]+\/save-as$/, label: '旧另存为' },
  { method: 'POST', pattern: /^\/md\/materials\/[^/]+\/submit$/, label: '旧提交' },
  { method: 'POST', pattern: /^\/md\/materials\/[^/]+\/publish$/, label: '旧发布' },
  { method: 'POST', pattern: /^\/md\/materials\/[^/]+\/revise$/, label: '旧升版' },
  { method: 'POST', pattern: /^\/md\/materials\/[^/]+\/disable$/, label: '旧停用' },
  { method: 'POST', pattern: /^\/md\/materials\/[^/]+\/enable$/, label: '旧启用' },
  { method: 'POST', pattern: /^\/md\/materials\/[^/]+\/scrap$/, label: '旧报废' },
  { method: 'POST', pattern: /^\/md\/materials\/[^/]+\/change$/, label: '旧变更单建单' },
  { method: 'POST', pattern: /^\/md\/material-changes\/[^/]+\/execute$/, label: '旧变更单执行' },
  { method: 'POST', pattern: /^\/md\/merge\/mark-golden$/, label: '旧归并标记' },
  { method: 'POST', pattern: /^\/md\/materials\/import\/commit$/, label: '旧批量导入提交' },
  { method: 'POST', pattern: /^\/md\/materials\/[^/]+\/receive-code$/, label: '旧编码回填' },
  { method: 'POST', pattern: /^\/md\/req-lines\/[^/]+\/receive-code$/, label: '旧申请行收号' },
  { method: 'POST', pattern: /^\/md\/req-lines\/[^/]+\/materialize$/, label: '旧申请行落料' },
];

export function legacyWriteRoutes(): ReadonlyArray<LegacyWriteRoute> {
  return LEGACY_WRITE_ROUTES;
}

export function createIsolationGate(enabled: boolean) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!enabled) return next();
    const method = req.method.toUpperCase();
    const hit = LEGACY_WRITE_ROUTES.find((route) => route.method === method && route.pattern.test(req.path));
    if (!hit) return next();
    res.status(409).json({
      title: '隔离模式已关闭旧写入',
      status: 409,
      code: 'ISOLATION_MODE',
      detail: `当前实例处于隔离模式（新旧模型并存验证）：旧入口「${hit.label}」已停用，`
        + '请使用新模型接口；本次未写入任何数据。',
    });
    return;
  };
}
